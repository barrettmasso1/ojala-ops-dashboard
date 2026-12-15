import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {PlatformVisibleCupReadingsStore,LOCAL_LEDGER_READ_HOST} from './localCupLedgerStorage';
const storage=vi.hoisted(()=>({storageGetSignedUrl:vi.fn()}));
vi.mock('./storage',()=>storage);
vi.mock('./_core/env',()=>({ENV:{forgeApiUrl:'https://forge.test',forgeApiKey:'fixture-only'}}));
const key='private/visible-cup-readings/v1/store-1/00000000-0000-4000-8000-000000000001/2026-01-20.json';
beforeEach(()=>{storage.storageGetSignedUrl.mockReset();storage.storageGetSignedUrl.mockResolvedValue(`https://${LOCAL_LEDGER_READ_HOST}/fixture?signature=fixture`);vi.stubGlobal('fetch',vi.fn());});
afterEach(()=>vi.unstubAllGlobals());
describe('visible scenes storage stays tenant-private',()=>{
 it.each([key.replace('store-1','store-2'),key.replace('private/','public/'),key.replace('private/',''),key.replace('visible-cup-readings','native-observation-inbox-latest')])('rejects %s before any network',async(other)=>{const store=new PlatformVisibleCupReadingsStore(1);await expect(store.read(other)).rejects.toThrow();await expect(store.compareAndPut(other,'{}',null)).rejects.toThrow();expect(fetch).not.toHaveBeenCalled();});
 it('reads only authorized private metadata',async()=>{vi.mocked(fetch).mockResolvedValue(new Response('{}',{status:200,headers:{etag:'"v1"'}}));await expect(new PlatformVisibleCupReadingsStore(1).read(key)).resolves.toEqual({text:'{}',etag:'"v1"'});expect(storage.storageGetSignedUrl).toHaveBeenCalledWith(key);});
 it('does not treat HTTP403 as absence',async()=>{vi.mocked(fetch).mockResolvedValue(new Response('',{status:403}));await expect(new PlatformVisibleCupReadingsStore(1).read(key)).rejects.toMatchObject({status:403});});
 it('does not accept CDN PUT as native conditional storage',async()=>{vi.mocked(fetch).mockResolvedValue(Response.json({url:`https://${LOCAL_LEDGER_READ_HOST}/fixture?signature=fixture`}));await expect(new PlatformVisibleCupReadingsStore(1).compareAndPut(key,'{}',null)).rejects.toThrow();expect(fetch).toHaveBeenCalledTimes(1);});
});
