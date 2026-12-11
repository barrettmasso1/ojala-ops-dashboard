"""Durable ingestion transport, distinct from the native CV ledger and its holds.
Imported by the installed workers only. No scheduler, credentials or networking
are enabled by importing this module. Receipts never certify CV or cup counts.
"""
from __future__ import annotations
import json,re,time
from ledger import canonical,digest,require,parse_aware,InvalidEvidence
from native_sync import build_document,SyncError

PROTOCOL='ojala_native_evidence_ingestion_v1'
BATCH_RECEIPT='ojala_native_observation_inbox_receipt_v1'
PHOTO_RECEIPT='ojala_native_evidence_inbox_receipt_v1'

def validate_capabilities(cap):
    require(isinstance(cap,dict) and cap.get('protocol')==PROTOCOL,'inbox_protocol_not_ready')
    for name,value in {'credentialScoped':True,'browserRequired':False,'externalAiRequired':False,
        'persistedReadbackRequired':True,'validationRequiredForReceipt':False,'preservesNativeLedgerFences':True,
        'createsPhysicalCounts':False,'createsSales':False,'authority':'ingestion_only','automaticValidation':False,
        'observationBatchEndpoint':'frigate.ingestLocalCupObservationBatch',
        'observationReceiptEndpoint':'frigate.localCupObservationInboxReceipt',
        'observationReceiptProtocol':BATCH_RECEIPT,'photoEndpoint':'frigate.ingestLocalCupEvidence',
        'photoReceiptEndpoint':'frigate.localCupEvidenceInboxReceipt','photoReceiptProtocol':PHOTO_RECEIPT}.items():
        require(cap.get(name)==value and type(cap.get(name)) is type(value),'inbox_capability_'+name)
    return cap

def validate_batch_receipt(receipt,envelope,store,device,day):
    require(isinstance(receipt,dict),'inbox_receipt_missing')
    expected={'protocol':BATCH_RECEIPT,'persisted':True,'authority':'ingestion_only','status':'recibido_sin_validar',
        'storeId':store,'deviceId':device,'businessDate':day,'cameraName':'handoff',
        'sequence':envelope['sequence'],'documentSha256':envelope['documentSha256'],
        'observationsPersisted':len(json.loads(envelope['documentJson'])['records']),
        'payloadAuthority':'sender_supplied_claims_only','nativeLedgerAdvanced':False,
        'nativeProofCreated':False,'externalAiInvoked':False,'physicalDeliveryCountCreated':False,'countsAreSales':False}
    for k,v in expected.items():
        require(receipt.get(k)==v and type(receipt.get(k)) is type(v),'inbox_receipt_'+k)
    require(parse_aware(receipt.get('receivedAt')).timestamp()<=time.time()+120,'inbox_receipt_future')
    return receipt

class InboxBatches:
    """Append-only local revision queue. Never clears or acknowledges native holds."""
    def __init__(self,ledger,config,transport):
        self.ledger=ledger;self.db=ledger.db;self.config=config;self.transport=transport
        self.db.execute('''CREATE TABLE IF NOT EXISTS native_inbox_batches(
            day TEXT NOT NULL,sequence INTEGER NOT NULL,document_sha TEXT NOT NULL,document_json TEXT NOT NULL,
            status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,dispatched REAL,absent_reads INTEGER NOT NULL DEFAULT 0,
            receipt TEXT,last_error TEXT,PRIMARY KEY(day,sequence))''')
        self.db.execute('''CREATE TABLE IF NOT EXISTS native_inbox_observations(
            id TEXT NOT NULL,revision INTEGER NOT NULL,payload_sha TEXT NOT NULL,receipt_sha TEXT NOT NULL,
            PRIMARY KEY(id,revision,payload_sha))''');self.db.commit()
    def prepare(self,day):
        old=self.db.execute('SELECT * FROM native_inbox_batches WHERE day=? ORDER BY sequence DESC LIMIT 1',(day,)).fetchone()
        text=build_document(self.ledger,day,self.config['deviceId']);sha=digest(text)
        if old and (old['status'] in ('unknown','blocked') or old['document_sha']==sha):return old
        seq=old['sequence']+1 if old else 1
        with self.db:self.db.execute('INSERT INTO native_inbox_batches(day,sequence,document_sha,document_json,status) VALUES(?,?,?,?,?)',(day,seq,sha,text,'pending'))
        return self.db.execute('SELECT * FROM native_inbox_batches WHERE day=? AND sequence=?',(day,seq)).fetchone()
    def cycle(self,day):
        if self.config.get('networkEnabled') is not True:return {'status':'disabled','networkAttempted':False}
        # A new protocol never bypasses an authorization failure on the same owner credential.
        tables={r[0] for r in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'native_sync' in tables and self.db.execute("SELECT 1 FROM native_sync WHERE last_error IN ('http_401','http_403') LIMIT 1").fetchone():
            return {'status':'authorization_hold','networkAttempted':False}
        if self.db.execute("SELECT 1 FROM native_inbox_batches WHERE last_error IN ('http_401','http_403') LIMIT 1").fetchone():
            return {'status':'authorization_hold','networkAttempted':False}
        row=self.prepare(day);seq=row['sequence']
        if row['status']=='acknowledged':return {'status':'received_unvalidated','sequence':seq,'networkAttempted':False}
        if row['status']=='blocked':return {'status':'blocked_requires_supported_correction','networkAttempted':False}
        envelope={'sequence':seq,'documentJson':row['document_json'],'documentSha256':row['document_sha']}
        try:
            validate_capabilities(self.transport._request('GET','frigate.evidenceIngestionCapabilities'))
            # Even a first dispatch reconciles the exact revision first. No daily latest pointer.
            try:
                receipt=self.transport._request('POST','frigate.localCupObservationInboxReceipt',{
                    'apiKey':self.transport._key(),'deviceId':self.config['deviceId'],'businessDate':day,
                    'sequence':seq,'documentSha256':row['document_sha']}).get('receipt')
            except SyncError as exc:
                # A 5xx is not verified absence. Only a never-dispatched, pinned
                # revision may try the negotiated origin's conditional create.
                # The durable dispatch marker below closes this path before I/O.
                if not (row['status']=='pending' and row['attempts']==0 and row['dispatched'] is None
                    and re.fullmatch(r'http_5[0-9]{2}',str(exc))):raise
                receipt=None
            if receipt is None and row['status']=='unknown':
                missing=row['absent_reads']+1
                settled=row['dispatched'] is not None and time.time()-row['dispatched']>=120 and missing>=2
                status='blocked' if settled and row['attempts']>=3 else 'pending' if settled else 'unknown'
                with self.db:self.db.execute('UPDATE native_inbox_batches SET status=?,absent_reads=?,last_error=? WHERE day=? AND sequence=?',
                    (status,missing,'verified_absence' if settled else 'awaiting_readback',day,seq))
                return {'status':status,'networkAttempted':True,'resent':False}
            if receipt is None:
                with self.db:self.db.execute("UPDATE native_inbox_batches SET status='unknown',attempts=attempts+1,dispatched=?,absent_reads=0 WHERE day=? AND sequence=?",(time.time(),day,seq))
                reply=self.transport._request('POST','frigate.ingestLocalCupObservationBatch',{'apiKey':self.transport._key(),**envelope})
                require(reply.get('success') is True,'inbox_application_not_confirmed')
                # Independent HTTP readback, not just the mutation response body.
                validate_batch_receipt(reply.get('receipt'),envelope,self.config['storeId'],self.config['deviceId'],day)
                receipt=self.transport._request('POST','frigate.localCupObservationInboxReceipt',{
                    'apiKey':self.transport._key(),'deviceId':self.config['deviceId'],'businessDate':day,
                    'sequence':seq,'documentSha256':row['document_sha']}).get('receipt')
            validate_batch_receipt(receipt,envelope,self.config['storeId'],self.config['deviceId'],day)
            with self.db:
                self.db.execute("UPDATE native_inbox_batches SET status='acknowledged',receipt=?,last_error=NULL WHERE day=? AND sequence=?",(canonical(receipt),day,seq))
                for record in json.loads(envelope['documentJson'])['records']:
                    value=json.loads(record['payloadJson'])
                    self.db.execute('INSERT OR IGNORE INTO native_inbox_observations VALUES(?,?,?,?)',
                        (value['observationId'],record['revision'],record['payloadSha256'],digest(canonical(receipt))))
            return {'status':'received_unvalidated','sequence':seq,'networkAttempted':True,'nativeLedgerAdvanced':False,'receipt':receipt}
        except (SyncError,InvalidEvidence,OSError,ValueError,KeyError,TypeError) as exc:
            reason=str(exc) if isinstance(exc,(SyncError,InvalidEvidence)) else type(exc).__name__
            if len(reason)>120 or '://' in reason:reason=type(exc).__name__
            dispatched=self.db.execute('SELECT dispatched FROM native_inbox_batches WHERE day=? AND sequence=?',(day,seq)).fetchone()[0]
            status='blocked' if reason in ('http_301','http_302','http_303','http_307','http_308','http_400','http_401','http_403','http_404','http_405','http_409','inbox_protocol_not_ready') or reason.startswith('inbox_receipt_') or reason.startswith('inbox_capability_') else 'unknown' if dispatched is not None or row['status']=='unknown' else 'pending'
            with self.db:self.db.execute('UPDATE native_inbox_batches SET status=?,last_error=? WHERE day=? AND sequence=?',(status,reason,day,seq))
            return {'status':'authorization_hold' if reason in ('http_401','http_403') else status,'reason':reason,
                'networkAttempted':True,'blindRetryAllowed':False,'nativeLedgerAdvanced':False}
