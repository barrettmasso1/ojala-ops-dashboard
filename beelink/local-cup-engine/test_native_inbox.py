import copy,json,tempfile,time,unittest
from datetime import datetime,timezone
from pathlib import Path
from unittest.mock import patch
from ledger import Ledger,canonical,digest,InvalidEvidence,verify_sidecar
from native_sync import Sync,SyncError,build_document
from native_inbox import InboxBatches,PROTOCOL,BATCH_RECEIPT,PHOTO_RECEIPT,validate_capabilities,validate_batch_receipt
from native_photos import PhotoQueue,PhotoHttp,acknowledged_observations,validate_photo_receipt,ORIGIN
from native_photo_validation import AutomaticPhotoValidation,validation_state
from test_ledger import track,meta,IMAGE
from test_native_photos import observation,receipt,Fake as PhotoFake
from test_native_photo_validation import Fake as ValidationFake

DAY='2026-10-22'
def capabilities():
 return {'protocol':PROTOCOL,'credentialScoped':True,'browserRequired':False,'externalAiRequired':False,
 'persistedReadbackRequired':True,'validationRequiredForReceipt':False,'preservesNativeLedgerFences':True,
 'createsPhysicalCounts':False,'createsSales':False,'authority':'ingestion_only','automaticValidation':False,
 'observationBatchEndpoint':'frigate.ingestLocalCupObservationBatch','observationReceiptEndpoint':'frigate.localCupObservationInboxReceipt',
 'observationReceiptProtocol':BATCH_RECEIPT,'photoEndpoint':'frigate.ingestLocalCupEvidence',
 'photoReceiptEndpoint':'frigate.localCupEvidenceInboxReceipt','photoReceiptProtocol':PHOTO_RECEIPT}
def batch_receipt(e):
 doc=json.loads(e['documentJson'])
 return {'protocol':BATCH_RECEIPT,'persisted':True,'authority':'ingestion_only','status':'recibido_sin_validar',
 'storeId':1,'deviceId':doc['deviceId'],'businessDate':doc['businessDate'],'cameraName':'handoff',
 'sequence':e['sequence'],'documentSha256':e['documentSha256'],'observationsPersisted':len(doc['records']),
 'receivedAt':datetime.now(timezone.utc).isoformat(),'payloadAuthority':'sender_supplied_claims_only',
 'nativeLedgerAdvanced':False,'nativeProofCreated':False,'externalAiInvoked':False,'physicalDeliveryCountCreated':False,'countsAreSales':False}
class BatchHttp:
 def __init__(self):self.calls=[];self.saved={};self.posts=0;self.fail=None;self.keys=0;self.after_send=None;self.receipt_errors=[]
 def _key(self):self.keys+=1;return 'unit-test-not-real'
 def _request(self,method,route,payload=None):
  self.calls.append((method,route,copy.deepcopy(payload)))
  if route.endswith('Capabilities'):return capabilities()
  if self.fail in ('http_401','http_403','http_302'):raise SyncError(self.fail)
  if route.endswith('InboxReceipt'):
   if self.receipt_errors:
    error=self.receipt_errors.pop(0)
    if error is not None:raise SyncError(error)
   if self.fail=='read_unavailable':raise SyncError('http_503')
   return {'receipt':copy.deepcopy(self.saved.get((payload['businessDate'],payload['sequence'])))}
  assert route=='frigate.ingestLocalCupObservationBatch'
  self.posts+=1
  if self.fail=='timeout_before':raise SyncError('network_or_response_uncertain')
  r=batch_receipt(payload);self.saved[(r['businessDate'],r['sequence'])]=copy.deepcopy(r)
  if self.after_send:self.after_send()
  if self.fail=='timeout_after':raise SyncError('network_or_response_uncertain')
  if self.fail=='bad_receipt':r['nativeProofCreated']=True
  return {'success':True,'receipt':r}

class InboxBatchTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);self.l=Ledger(self.root/'ledger.sqlite3');self.l.put(track())
  self.c={'networkEnabled':True,'storeId':1,'deviceId':'device-test'};self.api=BatchHttp();self.q=InboxBatches(self.l,self.c,self.api)
 def tearDown(self):self.l.close();self.tmp.cleanup()
 def cycle(self):return self.q.cycle(DAY)
 def state(self):return dict(self.l.db.execute('SELECT * FROM native_inbox_batches ORDER BY sequence DESC LIMIT 1').fetchone())
 def test_disabled_no_network_or_local_revision(self):
  self.c['networkEnabled']=False;self.assertFalse(self.cycle()['networkAttempted']);self.assertEqual(self.api.calls,[]);self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_batches').fetchone()[0],0)
 def test_receipt_does_not_ack_native_outbox(self):
  self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.l.snapshot(DAY)['outboxStates'],{'pending':1});self.assertFalse(self.api.saved[(DAY,1)]['nativeLedgerAdvanced'])
 def test_native_fence_hold_preserved_while_new_revisions_arrive(self):
  native=Sync(self.l,self.c,self.api);native.prepare(DAY)
  self.l.db.execute("UPDATE native_sync SET status='delivery_unknown',last_error='http_409_requires_receipt_readback'");self.l.db.commit()
  before=dict(self.l.db.execute('SELECT * FROM native_sync').fetchone());self.cycle();self.l.put(track(2));r=self.cycle()
  self.assertEqual(r['sequence'],2);self.assertEqual(r['receipt']['observationsPersisted'],2);self.assertEqual(before,dict(self.l.db.execute('SELECT * FROM native_sync').fetchone()))
 def test_unchanged_revision_no_resend(self):self.cycle();self.cycle();self.assertEqual(self.api.posts,1)
 def test_restart_keeps_revision(self):self.cycle();self.q=InboxBatches(self.l,self.c,self.api);self.cycle();self.assertEqual(self.api.posts,1)
 def test_preexisting_exact_receipt_zero_uploads(self):
  row=self.q.prepare(DAY);e={'sequence':1,'documentJson':row['document_json'],'documentSha256':row['document_sha']};self.api.saved[(DAY,1)]=batch_receipt(e)
  self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.api.posts,0);self.assertEqual(self.state()['attempts'],0);self.assertIsNone(self.state()['dispatched'])
 def test_pre_receipt_500_never_dispatched_creates_once_with_exact_readback(self):
  row=self.q.prepare(DAY);self.api.receipt_errors=['http_500']
  self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.api.posts,1)
  sent=[p for _,r,p in self.api.calls if r=='frigate.ingestLocalCupObservationBatch'][0]
  self.assertEqual(sent,{'apiKey':'unit-test-not-real','sequence':row['sequence'],'documentJson':row['document_json'],'documentSha256':row['document_sha']})
  reads=[p for _,r,p in self.api.calls if r.endswith('InboxReceipt')]
  self.assertEqual(len(reads),2);self.assertEqual(reads[0],reads[1]);self.assertEqual(self.state()['attempts'],1);self.assertEqual(self.state()['absent_reads'],0)
  self.cycle();self.assertEqual(self.api.posts,1)
 def test_pre_receipt_5xx_uncertain_write_never_reuses_first_dispatch_exception(self):
  self.api.receipt_errors=['http_500'];self.api.fail='timeout_after'
  self.assertEqual(self.cycle()['status'],'unknown');before=self.state();self.l.put(track(2))
  self.api.fail='read_unavailable'
  self.assertEqual(self.cycle()['status'],'unknown');self.assertEqual(self.cycle()['status'],'unknown')
  self.assertEqual(self.api.posts,1);self.assertEqual(self.state()['absent_reads'],0);self.assertIsNone(self.state()['receipt'])
  self.assertEqual(self.state()['document_json'],before['document_json']);self.assertEqual(self.state()['document_sha'],before['document_sha'])
  self.api.fail=None;self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.api.posts,1)
  self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_observations').fetchone()[0],1)
 def test_pre_receipt_5xx_crash_after_persist_restart_never_duplicates(self):
  self.api.receipt_errors=['http_500']
  def crash():raise SystemExit('simulated crash after server persistence')
  self.api.after_send=crash
  with self.assertRaises(SystemExit):self.cycle()
  self.l.close();self.l=Ledger(self.root/'ledger.sqlite3');self.q=InboxBatches(self.l,self.c,self.api)
  self.assertEqual(self.state()['status'],'unknown');self.assertEqual(self.state()['attempts'],1);self.assertIsNotNone(self.state()['dispatched'])
  self.api.after_send=None;self.api.fail='read_unavailable';self.assertEqual(self.cycle()['status'],'unknown');self.assertEqual(self.api.posts,1)
  self.api.fail=None;self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.api.posts,1)
 def test_pre_receipt_5xx_dispatch_marker_committed_before_mutation_io(self):
  original=self.api._request;self.api.receipt_errors=['http_500']
  def request(method,route,payload=None):
   if route=='frigate.ingestLocalCupObservationBatch':raise SystemExit('simulated crash before mutation I/O')
   return original(method,route,payload)
  with patch.object(self.api,'_request',side_effect=request):
   with self.assertRaises(SystemExit):self.cycle()
  self.l.close();self.l=Ledger(self.root/'ledger.sqlite3');self.q=InboxBatches(self.l,self.c,self.api)
  self.assertEqual(self.state()['status'],'unknown');self.assertEqual(self.state()['attempts'],1);self.assertIsNotNone(self.state()['dispatched'])
  self.api.fail='read_unavailable';self.cycle();self.assertEqual(self.api.posts,0);self.assertEqual(self.state()['absent_reads'],0)
 def test_timeout_after_persist_reconciles_without_upload(self):
  self.api.fail='timeout_after';self.assertEqual(self.cycle()['status'],'unknown');self.api.fail=None;self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.api.posts,1)
 def test_unknown_does_not_resend_on_first_absence(self):
  self.api.fail='timeout_before';self.cycle();self.api.fail=None;self.cycle();self.assertEqual(self.api.posts,1);self.assertEqual(self.state()['status'],'unknown')
 def test_retry_requires_two_settled_absences(self):
  self.api.fail='timeout_before';self.cycle();self.api.fail=None
  with patch('native_inbox.time.time',return_value=time.time()+121):self.cycle();self.cycle()
  self.assertEqual(self.api.posts,1);self.assertEqual(self.state()['status'],'pending');self.cycle();self.assertEqual(self.api.posts,2)
 def test_pre_receipt_500_two_absences_do_not_bypass_120_second_wait(self):
  now=time.time();self.api.receipt_errors=['http_500'];self.api.fail='timeout_before'
  with patch('native_inbox.time.time',return_value=now):self.cycle()
  self.api.fail=None
  with patch('native_inbox.time.time',return_value=now+119):
   self.cycle();self.cycle();self.assertEqual(self.state()['status'],'unknown');self.assertEqual(self.api.posts,1)
  with patch('native_inbox.time.time',return_value=now+120):
   self.cycle();self.assertEqual(self.state()['status'],'pending');self.assertEqual(self.api.posts,1)
   self.cycle();self.assertEqual(self.api.posts,2)
 def test_pre_receipt_500_full_retry_lifecycle_stops_at_three_attempts(self):
  now=time.time();self.api.receipt_errors=['http_500'];self.api.fail='timeout_before'
  with patch('native_inbox.time.time',return_value=now):self.cycle()
  for attempt in (1,2,3):
   with patch('native_inbox.time.time',return_value=now+121*attempt):
    self.api.fail=None;self.cycle();self.assertEqual(self.state()['status'],'unknown');self.assertEqual(self.api.posts,attempt)
    self.cycle();self.assertEqual(self.state()['status'],'blocked' if attempt==3 else 'pending')
    self.api.fail='timeout_before';self.cycle();self.assertEqual(self.api.posts,min(attempt+1,3))
  self.assertEqual(self.state()['attempts'],3);n=len(self.api.calls);self.cycle();self.assertEqual(len(self.api.calls),n)
 def test_three_attempt_limit(self):
  self.api.fail='timeout_before';self.cycle();self.l.db.execute('UPDATE native_inbox_batches SET attempts=3,dispatched=?',(time.time()-121,));self.l.db.commit();self.api.fail=None;self.cycle();self.cycle();self.assertEqual(self.state()['status'],'blocked');self.cycle();self.assertEqual(self.api.posts,1)
 def test_401_holds_all_days(self):
  self.api.fail='http_401';self.assertEqual(self.cycle()['status'],'authorization_hold');n=len(self.api.calls);self.assertFalse(self.q.cycle('2026-10-23')['networkAttempted']);self.assertEqual(len(self.api.calls),n)
 def test_pre_receipt_403_holds_all_days_without_dispatch(self):
  self.api.receipt_errors=['http_403'];self.assertEqual(self.cycle()['status'],'authorization_hold')
  self.assertEqual(self.api.posts,0);self.assertEqual(self.state()['attempts'],0);self.assertIsNone(self.state()['dispatched']);self.assertEqual(self.state()['absent_reads'],0)
  n=len(self.api.calls);self.assertEqual(self.cycle()['status'],'authorization_hold');self.assertEqual(self.q.cycle('2026-10-23')['status'],'authorization_hold');self.assertEqual(len(self.api.calls),n)
 def test_access_denied_and_uncertain_read_are_not_absence_or_first_dispatch(self):
  for error in ('AccessDenied','network_or_response_uncertain','http_404','http_409','http_500AccessDenied'):
   with self.subTest(error=error):
    self.l.db.execute('DELETE FROM native_inbox_batches');self.l.db.commit();self.api.receipt_errors=[error]
    self.cycle();self.assertEqual(self.api.posts,0);self.assertEqual(self.state()['attempts'],0);self.assertEqual(self.state()['absent_reads'],0)
 def test_dispatched_pending_retry_cannot_use_5xx_first_dispatch_exception(self):
  self.api.fail='timeout_before';self.cycle();self.api.fail=None
  with patch('native_inbox.time.time',return_value=time.time()+121):self.cycle();self.cycle()
  self.assertEqual(self.state()['status'],'pending');self.api.receipt_errors=['http_500']
  self.assertEqual(self.cycle()['status'],'unknown');self.assertEqual(self.api.posts,1);self.assertEqual(self.state()['attempts'],1)
 def test_unknown_without_dispatch_marker_cannot_use_5xx_first_dispatch_exception(self):
  self.q.prepare(DAY);self.l.db.execute("UPDATE native_inbox_batches SET status='unknown'");self.l.db.commit();self.api.receipt_errors=['http_500']*3
  for _ in range(3):self.assertEqual(self.cycle()['status'],'unknown')
  self.assertEqual(self.api.posts,0);self.assertEqual(self.state()['attempts'],0);self.assertEqual(self.state()['absent_reads'],0)
 def test_prior_attempt_without_dispatch_marker_cannot_use_5xx_first_dispatch_exception(self):
  self.q.prepare(DAY);self.l.db.execute('UPDATE native_inbox_batches SET attempts=1');self.l.db.commit();self.api.receipt_errors=['http_500']
  self.cycle();self.assertEqual(self.api.posts,0);self.assertEqual(self.state()['attempts'],1)
 def test_prior_403_hold_is_not_bypassed(self):
  native=Sync(self.l,self.c,self.api);native.prepare(DAY);self.l.db.execute("UPDATE native_sync SET status='blocked',last_error='http_403'");self.l.db.commit();self.assertFalse(self.cycle()['networkAttempted']);self.assertEqual(self.api.calls,[])
 def test_wrong_scope_never_admitted(self):
  row=self.q.prepare(DAY);e={'sequence':1,'documentJson':row['document_json'],'documentSha256':row['document_sha']};r=batch_receipt(e);r['storeId']=2;self.api.saved[(DAY,1)]=r;self.assertEqual(self.cycle()['status'],'blocked');self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_observations').fetchone()[0],0)
 def test_automatic_proof_receipt_is_rejected(self):self.api.fail='bad_receipt';self.assertEqual(self.cycle()['status'],'blocked')
 def test_read_unavailable_after_first_create_is_not_absence_or_ack(self):
  self.api.fail='read_unavailable';self.assertEqual(self.cycle()['status'],'unknown');self.assertEqual(self.api.posts,1)
  self.assertEqual(self.state()['status'],'unknown');self.assertIsNone(self.state()['receipt']);self.assertEqual(self.state()['absent_reads'],0)
  self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_observations').fetchone()[0],0)
  self.cycle();self.assertEqual(self.api.posts,1);self.assertEqual(self.state()['absent_reads'],0)
  self.api.fail=None;self.assertEqual(self.cycle()['status'],'received_unvalidated');self.assertEqual(self.api.posts,1)
 def test_capability_5xx_never_dispatches_or_reads_key(self):
  with patch.object(self.api,'_request',side_effect=SyncError('http_500')):self.cycle()
  self.assertEqual(self.api.posts,0);self.assertEqual(self.api.keys,0);self.assertEqual(self.state()['attempts'],0)
 def test_pre_receipt_5xx_still_requires_durable_mutation_receipt(self):
  self.api.receipt_errors=['http_500'];self.api.fail='bad_receipt'
  self.assertEqual(self.cycle()['status'],'blocked');self.assertIsNone(self.state()['receipt'])
  self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_observations').fetchone()[0],0)
 def test_pre_receipt_5xx_still_requires_exact_independent_readback(self):
  self.api.receipt_errors=['http_500']
  self.api.after_send=lambda:self.api.saved[(DAY,1)].update(documentSha256='f'*64)
  self.assertEqual(self.cycle()['status'],'blocked');self.assertIsNone(self.state()['receipt'])
  self.assertEqual(self.api.posts,1);self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_observations').fetchone()[0],0)
 def test_metadata_receipts_never_include_document_or_photo(self):
  self.cycle()
  for _,route,p in self.api.calls:
   if route.endswith('InboxReceipt'):self.assertEqual(set(p),{'apiKey','deviceId','businessDate','sequence','documentSha256'})
 def test_source_update_during_dispatch_not_falsely_admitted(self):
  self.api.after_send=lambda:self.l.put(track(2));self.cycle();self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_inbox_observations').fetchone()[0],1);self.api.after_send=None;self.assertEqual(self.cycle()['receipt']['observationsPersisted'],2)
 def test_photo_discovery_uses_admitted_revision_without_native_ack(self):
  o=track();self.l.put(o,verify_sidecar(meta(o),IMAGE,o));self.cycle();rows=acknowledged_observations(self.root,DAY,'device-test');self.assertEqual(len(rows),1);self.assertEqual(self.l.snapshot(DAY)['outboxStates'],{'pending':1})
 def test_boolean_store_is_rejected(self):
  row=self.q.prepare(DAY);e={'sequence':1,'documentJson':row['document_json'],'documentSha256':row['document_sha']};r=batch_receipt(e);r['storeId']=True
  with self.assertRaises(InvalidEvidence):validate_batch_receipt(r,e,1,'device-test',DAY)
 def test_capability_checked_before_key(self):
  original=self.api._request;self.api._request=lambda m,r,p=None:{} if r.endswith('Capabilities') else original(m,r,p);self.assertEqual(self.cycle()['status'],'blocked');self.assertEqual(self.api.keys,0)
 def test_numeric_boolean_capability_rejected(self):
  cap=capabilities();cap['credentialScoped']=1
  with self.assertRaises(InvalidEvidence):validate_capabilities(cap)
 def test_installed_sync_dispatches_to_inbox_when_advertised(self):
  from native_sync import synchronize_days
  self.api.capabilities=lambda:{'durableIngestionProtocol':PROTOCOL}
  native=Sync(self.l,self.c,self.api)
  result=synchronize_days(native,self.l,self.c,[DAY])
  self.assertEqual(result[0]['status'],'received_unvalidated');self.assertEqual(self.api.posts,1)
  self.assertEqual(self.l.db.execute('SELECT count(*) FROM native_sync').fetchone()[0],0)
 def test_installed_sync_disabled_does_not_query_capabilities(self):
  from native_sync import synchronize_days
  self.c['networkEnabled']=False
  native=Sync(self.l,self.c,self.api);self.api.capabilities=lambda:(_ for _ in ()).throw(AssertionError('network on disabled worker'))
  self.assertEqual(synchronize_days(native,self.l,self.c,[DAY])[0]['status'],'disabled')
 def test_installed_sync_retains_legacy_without_new_capability(self):
  from native_sync import synchronize_days
  from test_native_sync import FakeNative
  api=FakeNative();native=Sync(self.l,self.c,api)
  self.assertEqual(synchronize_days(native,self.l,self.c,[DAY])[0]['status'],'acknowledged');self.assertEqual(api.sends,1)

def inbox_photo_receipt(o):
 r=receipt(o);r.update(protocol=PHOTO_RECEIPT,status='recibido_sin_validar',authority='ingestion_only',automaticValidation=None,nativeProofCreated=False,
 sourceObservationAuthority='sender_supplied_envelope_only',sourceObservationSha256=digest(canonical(o)),deferredAnalysisRequested=False,analysisStatus='pending_review')
 return r
class InboxPhotoFake(PhotoFake):
 def __init__(self,o):super().__init__(o);self.ingestion_mode=True;self.sent=[]
 def send(self,p):
  self.posts+=1;self.sent.append(copy.deepcopy(p));self.saved=inbox_photo_receipt(self.o)
  if self.fail=='timeout_after':raise SyncError('network_or_response_uncertain')
  return {'success':True,'receipt':self.saved}
class InboxPhotoTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.q=PhotoQueue(Path(self.tmp.name)/'photos.db');self.o=observation();self.q.discover([self.o]);self.api=InboxPhotoFake(self.o);self.c={'networkEnabled':True,'automaticValidationEnabled':True,'storeId':1}
 def tearDown(self):self.q.close();self.tmp.cleanup()
 def cycle(self):return self.q.cycle(self.api,self.c,lambda o:{'observationId':o['observationId'],'imageDataUrl':'data:image/jpeg;base64,TEST'})
 def test_new_receipt_acknowledged_only_as_unvalidated(self):
  self.cycle();self.assertEqual(validation_state(self.api.saved,self.o,1),'received_unvalidated');self.assertEqual(self.api.reads,2)
 def test_upload_binds_original_observation(self):self.cycle();self.assertEqual(self.api.sent[0]['sourceObservationJson'],canonical(self.o))
 def test_receipt_hash_conflict_rejected(self):
  r=inbox_photo_receipt(self.o);r['sourceObservationSha256']='f'*64
  with self.assertRaises(InvalidEvidence):validate_photo_receipt(r,self.o,1)
 def test_lost_ack_preserves_source_bytes_across_revisions(self):
  self.api.fail='timeout_after';self.cycle();changed=copy.deepcopy(self.o);changed['size']='mediano';self.q.discover([changed]);self.api.fail=None;self.cycle();row=self.q.db.execute('SELECT * FROM photos').fetchone();self.assertEqual(row['status'],'acknowledged');self.assertEqual(row['observation'],canonical(self.o));self.assertEqual(self.api.posts,1)
 def test_acknowledged_payload_stays_fixed(self):
  self.cycle();changed=copy.deepcopy(self.o);changed['size']='litro';self.q.discover([changed]);self.assertEqual(self.q.db.execute('SELECT observation FROM photos').fetchone()[0],canonical(self.o))
 def test_inbox_never_finalizes(self):
  self.cycle();v=AutomaticPhotoValidation(self.q.db);self.api._request=lambda *a:(_ for _ in ()).throw(AssertionError('unexpected finalize'));caps=self.api.capabilities();caps.update(automaticValidationProtocol='ojala_local_automatic_validation_v1',humanApprovalRequired=False);self.api.capabilities=lambda:caps
  r=v.cycle(self.api,self.c);self.assertEqual(r['states'],{'received_unvalidated':1});self.assertEqual(self.api.posts,1)
 def test_downgrade_does_not_send_pinned_photo_to_legacy(self):
  self.api.fail='timeout_after';self.cycle();self.api.ingestion_mode=False;r=self.cycle();self.assertEqual(self.api.posts,1);self.assertEqual(r['results'][0]['status'],'blocked')
 def test_exclusion_preserved_separately_from_fixed_envelope(self):
  self.api.fail='timeout_after';self.cycle();changed=copy.deepcopy(self.o);changed['sourceFalsePositive']=True;self.q.discover([changed]);row=self.q.db.execute('SELECT * FROM photos').fetchone();self.assertEqual(row['source_excluded'],1);self.assertEqual(row['observation'],canonical(self.o))
 def test_photo_receipt_request_contains_no_image(self):
  h=PhotoHttp(ORIGIN,Path('/no-key'),1);h.ingestion_mode=True;h.inbox_payload_builder=lambda o:{'imageDataUrl':'private','capture':{},'deviceId':o['deviceId']}
  with patch.object(h,'_key',return_value='fixture'),patch.object(h,'_request',return_value={'receipt':None}) as request:h.receipt(self.o)
  self.assertEqual(request.call_args.args[1],'frigate.localCupEvidenceInboxReceipt');self.assertNotIn('imageDataUrl',request.call_args.args[2]);self.assertEqual(request.call_args.args[2]['sourceObservationJson'],canonical(self.o))
 def test_photo_capabilities_negotiate_before_credential(self):
  h=PhotoHttp(ORIGIN,Path('/no-key'),1)
  with patch.object(h,'_key',side_effect=AssertionError('premature credential read')),patch.object(h,'_request',side_effect=[{'durableIngestionProtocol':PROTOCOL},capabilities()]) as request:h.capabilities()
  self.assertTrue(h.ingestion_mode);self.assertEqual([call.args[1] for call in request.call_args_list],['frigate.localEvidenceCapabilities','frigate.evidenceIngestionCapabilities'])
 def test_photo_send_uses_independent_endpoint(self):
  h=PhotoHttp(ORIGIN,Path('/no-key'),1);h.ingestion_mode=True
  with patch.object(h,'_key',return_value='fixture'),patch.object(h,'_request',return_value={}) as request:h.send({'sourceObservationJson':canonical(self.o)})
  self.assertEqual(request.call_args.args[1],'frigate.ingestLocalCupEvidence')
 def test_native_validation_keeps_original_receipt_route(self):
  legacy=receipt(self.o);self.q.acknowledge(self.o,legacy,1);api=ValidationFake(self.o);api.native_receipt=api.receipt;api.receipt=lambda o:(_ for _ in ()).throw(AssertionError('inbox route used for legacy validation'))
  r=AutomaticPhotoValidation(self.q.db).cycle(api,self.c);self.assertEqual(r['states'],{'verified':1})

if __name__=='__main__':unittest.main()
