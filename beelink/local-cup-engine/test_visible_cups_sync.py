import hashlib, json, tempfile, unittest
from pathlib import Path
from visible_cups_sync import send_visible_file, PROTOCOL
from native_sync import SyncError

class Transport:
    def __init__(self): self.sent=0; self.ready=False; self.lost=False; self.denied=False; self.calls=[]
    def _key(self): return 'fixture-only'
    def _request(self, method, procedure, data=None):
        self.calls.append(procedure)
        if self.denied: raise SyncError('http_403')
        if procedure.endswith('Capabilities'): return {'protocol':PROTOCOL,'authority':'visible_snapshot_only','credentialScoped':True,'createsPhysicalCounts':False,'createsSales':False,'sumsSnapshots':False}
        if procedure.endswith('Receipt'):
            return {'receipt':None if not self.ready else {'storeId':1,'deviceId':'fixture-device','businessDate':'2026-01-20','authority':'visible_snapshot_only','records':[{'id':'fixture','observedAt':'2026-01-21T01:00:00Z','visibleCups':2,'labels':['pint','sin etiqueta']}]}}
        self.sent+=1; self.ready=True
        if self.lost: raise SyncError('network_or_response_uncertain')
        assert data is not None
        return {'success':True,'receipt':{'sourceFileSha256':hashlib.sha256(data['jsonlText'].encode()).hexdigest()}}

class VisibleSyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.source=Path(self.tmp.name)/'source.jsonl'; self.journal=Path(self.tmp.name)/'journal.json'
        self.source.write_text(json.dumps({'observed_at':'2026-01-20T18:00:00-07:00','visible_cups':2,'labels':['pint','sin etiqueta']})+'\n')
        self.config={'networkEnabled':True,'storeId':1,'deviceId':'fixture-device'}; self.transport=Transport()
    def send(self): return send_visible_file(self.transport,self.config,self.source,self.journal,'America/Mazatlan')
    def test_confirmed_send_and_repeat_do_not_duplicate(self):
        self.assertEqual(self.send()['status'],'received'); self.assertEqual(self.send()['status'],'received'); self.assertEqual(self.transport.sent,1)
        self.assertEqual(json.loads(self.journal.read_text())['status'],'acknowledged')
    def test_lost_ack_reconciles_without_resend(self):
        self.transport.lost=True
        with self.assertRaises(SyncError): self.send()
        self.assertEqual(json.loads(self.journal.read_text())['status'],'unknown')
        self.assertEqual(self.send()['status'],'received'); self.assertEqual(self.transport.sent,1)
    def test_unknown_with_missing_receipt_is_not_resent(self):
        digest=hashlib.sha256(self.source.read_bytes()).hexdigest(); self.journal.write_text(json.dumps({'sourceFileSha256':digest,'status':'unknown'}))
        self.assertEqual(self.send()['status'],'awaiting_exact_readback'); self.assertEqual(self.transport.sent,0)
    def test_authorization_failure_never_sends(self):
        self.transport.denied=True
        with self.assertRaisesRegex(SyncError,'http_403'): self.send()
        self.assertEqual(self.transport.sent,0); self.assertFalse(self.journal.exists())
    def test_disabled_never_touches_network(self):
        self.config['networkEnabled']=False; self.assertEqual(self.send()['status'],'disabled'); self.assertEqual(self.transport.calls,[])
    def test_first_prereceipt_500_can_dispatch_once_after_capability_negotiation(self):
        original=self.transport._request
        def request(method,procedure,data=None):
            if procedure.endswith('Receipt') and not self.transport.ready: raise SyncError('http_500')
            return original(method,procedure,data)
        self.transport._request=request
        self.assertEqual(self.send()['status'],'received');self.assertEqual(self.transport.sent,1)
    def test_uncertain_dispatch_never_uses_prereceipt_500_as_permission_to_resend(self):
        digest=hashlib.sha256(self.source.read_bytes()).hexdigest();self.journal.write_text(json.dumps({'sourceFileSha256':digest,'status':'unknown'}))
        original=self.transport._request
        def request(method,procedure,data=None):
            if procedure.endswith('Receipt'): raise SyncError('http_500')
            return original(method,procedure,data)
        self.transport._request=request
        with self.assertRaisesRegex(SyncError,'http_500'):self.send()
        self.assertEqual(self.transport.sent,0)

if __name__=='__main__': unittest.main()
