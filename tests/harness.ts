import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {lotServer} from '../src/server.js';
import {Store} from '../src/core/store.js';
import type {Agreement, AgreementVersion, Terms} from '../src/commission/agreement.js';
import type {Artwork} from '../src/commission/artwork.js';
import type {Lot, PackagingProof} from '../src/plant/lots.js';
import type {Inspection} from '../src/plant/clearance.js';
import type {Dispatch} from '../src/market/dispatch.js';

const directory = {
  register: {org:'regional',role:'registry'},
  brand: {org:'orchard',role:'brand'},
  plant: {org:'mill',role:'plant'},
  lab: {org:'mill',role:'lab'},
  warehouse: {org:'mill',role:'warehouse'},
  recipient: {org:'market',role:'warehouse'},
  north: {org:'north-county',role:'regulator'},
  south: {org:'south-county',role:'regulator'},
  outside: {org:'other-brand',role:'brand'},
  otherPlant: {org:'other-plant',role:'plant'},
};
type Staff = keyof typeof directory;

export const brandAddress = '北县示范路 31 号';
export const plantAddress = '南县示范路 8 号';
export const demoContact = '北县委托方服务台';

export const terms: Terms = {
  product:'演示谷物脆片',category:'cereal',brandPermit:'permit-brand',plantPermit:'permit-plant',
  validFrom:'2026-01-01T00:00:00.000Z',validUntil:'2027-01-01T00:00:00.000Z',maxUnits:300,
  metrics:[{name:'net-mass',unit:'g',minimum:150,maximum:160},
    {name:'seal-check',unit:'score',minimum:9,maximum:10}],
};

export async function bench() {
  const folder = await mkdtemp(join(tmpdir(), 'commissioned-desk-'));
  const path = join(folder, 'desk.sqlite');
  const accounts = Object.entries(directory).map(([id, entry]) => ({
    ...entry,id,secret:randomBytes(32).toString('base64url'),
  }));
  let now = '2026-02-13T16:00:00.000Z';
  let tick = 0;
  let origin = '';
  let store:Store;
  let server:ReturnType<typeof lotServer>;
  const open = async () => {
    store = new Store(path);
    server = lotServer(store, accounts, () => now);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    origin = 'http://127.0.0.1:' + address.port;
  };
  const close = async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
  };
  await open();
  const call = async (path:string, actor?:Staff, body?:unknown, type='application/json') => {
    const headers:Record<string,string> = {};
    if(actor) {
      const account = accounts.find(row => row.id === actor);
      assert.ok(account);
      headers.Authorization = 'Bearer ' + account.secret;
    }
    if(body!==undefined) {
      headers['Content-Type'] = type;
    }
    const result=await fetch(origin+path, {
      method:body===undefined?'GET':'POST',headers,
      body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body),
    });
    return {status:result.status,body:await result.json() as unknown,headers:result.headers};
  };
  const post = (actor:Staff,name:string,body:Record<string,unknown>,key?:string) =>
    call('/commands/'+name,actor,{request:key??'r'+(++tick),...body});
  return {
    call,post,
    async command<T>(actor:Staff,name:string,body:Record<string,unknown>,key?:string):Promise<T> {
      const result=await post(actor,name,body,key);
      assert.equal(result.status,200, name+ ' '+JSON.stringify(result.body));
      return result.body as T;
    },
    async rejected(actor:Staff,name:string,body:Record<string,unknown>,status:number,code:string,key?:string) {
      const result=await post(actor,name,body,key);
      assert.equal(result.status,status,JSON.stringify(result.body));
      assert.equal((result.body as {error:string}).error,code);
    },
    async get<T>(path:string,actor?:Staff):Promise<T> {
      const result=await call(path,actor);
      assert.equal(result.status,200,JSON.stringify(result.body));
      return result.body as T;
    },
    at:()=>now,
    advance(minutes=1) {
      now=new Date(Date.parse(now)+minutes*60_000).toISOString();
      return now;
    },
    async reboot() { await close(); await open(); },
    async dispose() { await close(); await rm(folder,{recursive:true,force:true}); },
  };
}
export type Bench = Awaited<ReturnType<typeof bench>>;

export async function register(h:Bench) {
  for(const item of [
    {party:'orchard',type:'brand',name:'示范谷物商行',address:brandAddress,contact:demoContact,county:'north-county'},
    {party:'mill',type:'plant',name:'示范谷物工厂',address:plantAddress,contact:'南县工厂服务台',county:'south-county'},
    {party:'other-plant',type:'plant',name:'另一示范工厂',address:'南县试验路 3 号',contact:'其他服务台',county:'south-county'},
  ]) {
    await h.command('register','register-party',item);
  }
  for(const [party,permit] of [['orchard','permit-brand'],['mill','permit-plant']]) {
    await h.command('register','grant-permit',{party,permit,categories:['cereal'],
      validFrom:terms.validFrom,validUntil:terms.validUntil});
  }
}

export const proposal = (newTerms:Terms=terms) => ({agreement:'A1',plant:'mill',terms:newTerms});
export const signInput = (row:Agreement) => ({
  agreement:row.id,version:row.revision,fingerprint:row.fingerprint,
});
export const labelBody = (contract:string, artwork='mark-1', address=brandAddress) => ({
  agreementVersion:contract,artwork,
  brand:{heading:'委托方',name:'示范谷物商行',address},
  plant:{heading:'受托单位',name:'示范谷物工厂',address:plantAddress},
  customerContact:demoContact,
});

export async function label(h:Bench,contract:string,artwork='mark-1',address=brandAddress) {
  const draft=await h.command<Artwork>('brand','create-artwork',labelBody(contract,artwork,address));
  const signed=await h.command<Artwork>('plant','approve-artwork',{
    artwork,version:draft.revision,fingerprint:draft.fingerprint,
  });
  return h.command<Artwork>('brand','approve-artwork',{
    artwork,version:signed.revision,fingerprint:draft.fingerprint,
  });
}

export async function signedAgreement(h:Bench) {
  await register(h);
  const proposed=await h.command<Agreement>('brand','propose-agreement',proposal());
  return h.command<AgreementVersion>('plant','sign-agreement',signInput(proposed));
}

export interface Seed {
  contract: AgreementVersion;
  artwork: Artwork;
}

export async function ready(h:Bench):Promise<Seed> {
  const contract=await signedAgreement(h);
  const artwork=await label(h,contract.id);
  return {contract,artwork};
}

export const lotBody = (h:Bench,seed:Seed,lot='L1',produced=60,supplierLot='S1') => ({
  lot,agreement:seed.contract.agreementId,agreementVersion:seed.contract.id,
  artwork:seed.artwork.id,produced,producedAt:h.at(),
  sources:[{supplier:'grower',supplierLot,material:'grain',quantityGrams:120_000}],
});

export const labBody = (h:Bench,lot:Lot,version:number,key='lab1',weight=155) => ({
  lot:lot.id,version,inspection:key,report:'document-'+key,collectedAt:h.at(),
  readings:[{name:'net-mass',unit:'g',value:weight},{name:'seal-check',unit:'score',value:10}],
});

export const packingBody = (h:Bench,lot:Lot,version:number,key='proof1') => ({
  lot:lot.id,version,proof:key,printRun:'print-'+key,artworkFingerprint:lot.artworkFingerprint,
  printed:lot.produced+10,applied:lot.produced,destroyed:4,retained:6,
  witnessedAt:h.at(),statement:'实贴数量及剩余标签经清点',
});

export function releaseBody(lot:Lot,version:number,inspection:Inspection,packing:PackagingProof) {
  return {lot:lot.id,version,inspection:inspection.id,
    inspectionFingerprint:inspection.fingerprint,packagingProof:packing.id};
}

export async function release(h:Bench,seed:Seed,lot='L1',supply='S1') {
  const opened=await h.command<Lot>('plant','open-lot',lotBody(h,seed,lot,60,supply));
  h.advance();
  const first=await h.command<Inspection>('lab','record-inspection',labBody(h,opened,1,'lab-'+lot));
  const packed=await h.command<PackagingProof>('plant','check-packaging',packingBody(h,opened,2,'proof-'+lot));
  return h.command<Lot>('brand','release-lot',releaseBody(opened,3,first,packed));
}

export async function receiver(h:Bench) {
  await h.command('brand','add-receiver',{
    receiver:'R1',destination:'market',code:'branch-01',channel:'shop',
    address:'门店收货入口',contact:'门店收货组',
  });
}

export const loadBody = (lot:Lot,qty:number,key='D1') => ({
  dispatch:key,docket:'docket-'+key,receiver:'R1',lines:[{lot:lot.id,qty,version:lot.revision}],
});

export const receiptBody = (h:Bench, dispatch:Dispatch, lot:Lot, received:number, refused:number) => ({
  dispatch:dispatch.id,version:dispatch.revision,signedAt:h.at(),code:'receipt-'+dispatch.id,
  lines:[{lot:lot.id,received,refused}],
});

export interface LotTrace {
  lot:Lot;
  inventory:{shippable:number;allocated:number;held:number;returnedInIsolation:number};
  release:{lastResult:string;inspections:Inspection[];packaging:PackagingProof[]};
  releaseBlock:{code:string}|null;
}

export const lotTrace=(h:Bench,key='L1')=>h.get<LotTrace>('/desk/lot/'+key,'brand');
