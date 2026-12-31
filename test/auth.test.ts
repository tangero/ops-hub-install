import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { canRead } from "../src/auth";
import type { Env } from "../src/types";

const TEAM = "tym.cloudflareaccess.com";
const AUD = "a".repeat(64);
const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD } as Env;
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };

let keys: CryptoKeyPair;
let stranger: CryptoKeyPair;
beforeAll(async () => {
  keys = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
  stranger = (await crypto.subtle.generateKey(RSA, true, ["sign", "verify"])) as CryptoKeyPair;
});
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url !== `https://${TEAM}/cdn-cgi/access/certs`) throw new Error("nečekaná adresa " + url);
    return Response.json({ keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" }] });
  }));
});
afterEach(() => vi.unstubAllGlobals());

const b64 = (data: string | ArrayBuffer) => Buffer.from(data as string).toString("base64url");
const inHour = () => Math.floor(Date.now() / 1000) + 3600;
// Tvar podle dokumentace Cloudflare: člověk má email a sub, servisní token common_name a prázdné sub.
const person = () => ({ aud: [AUD], email: "vlastnik@example.com", exp: inHour(), iss: `https://${TEAM}`, type: "app", sub: "u1" });
const service = () => ({ aud: [AUD], exp: inHour(), iss: `https://${TEAM}`, type: "app", common_name: "abc.access", sub: "" });

async function read(payload: object, pair = keys, e = env): Promise<boolean> {
  const head = `${b64(JSON.stringify({ alg: "RS256", kid: "k1" }))}.${b64(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(head));
  return canRead(new Request("https://hub/v1/overview", { headers: { "Cf-Access-Jwt-Assertion": `${head}.${b64(sig)}` } }), e);
}

describe("čtení přes Cloudflare Access", () => {
  it("pustí přihlášeného vlastníka i servisní token, bez READ_TOKEN", async () => {
    expect(await read(person())).toBe(true);
    expect(await read(service())).toBe(true);
  });
  it("odmítne prošlý token, cizí aplikaci, cizí tým a cizí podpis", async () => {
    expect(await read({ ...person(), exp: inHour() - 7200 })).toBe(false);
    expect(await read({ ...person(), aud: ["jina"] })).toBe(false);
    expect(await read({ ...person(), iss: "https://jiny.cloudflareaccess.com" })).toBe(false);
    expect(await read(person(), stranger)).toBe(false);
  });
  it("bez nastavení Accessu nepustí ani platný token", async () => {
    expect(await read(person(), keys, {} as Env)).toBe(false);
  });
});

import { author } from "../src/auth";
it("správu přes Access má jen výslovně zvolený podepsaný uživatel",async()=>{
  const signed=async(payload:object)=>{
    const head=`${b64(JSON.stringify({alg:"RS256",kid:"k1"}))}.${b64(JSON.stringify(payload))}`;
    const sig=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",keys.privateKey,new TextEncoder().encode(head));
    return new Request("https://hub/v1/findings/1",{headers:{"Cf-Access-Jwt-Assertion":head+"."+b64(sig)}});
  };
  const writer={...env,ACCESS_WRITERS:person().email};
  expect(await author(await signed(person()),env)).toBeNull();
  expect(await author(await signed(person()),writer)).toBe(person().email);
  expect(await author(await signed({...person(),email:"jiny@example.org"}),writer)).toBeNull();
  expect(await author(await signed({...service(),email:person().email}),writer)).toBeNull();
});

it("osobní Access vyžaduje stejnou osobní identitu i pro čtení", async () => {
  const personal = { ...env, ACCESS_WRITERS: person().email, ACCESS_OWNER_ONLY: "1" };
  expect(await read(person(), keys, personal)).toBe(true);
  expect(await read({ ...person(), email: "nekdo@example.org" }, keys, personal)).toBe(false);
  expect(await read({ ...service(), email: person().email }, keys, personal)).toBe(false);
  expect(await read(person(), keys, { ...personal, ACCESS_WRITERS: "" })).toBe(false);
  expect(await read(person(), stranger, personal)).toBe(false);
});

it("shodný klíč určený pro MCP a čtení nebo správu nepovolí přístup k interním datům",async()=>{
  const key="x".repeat(48);
  const req=new Request("https://hub/v1/overview",{headers:{authorization:"Bearer "+key}});
  for(const name of ["READ_TOKEN","WRITE_TOKEN"]){
    const same={...env,[name]:key,MCP_TOKEN:key};
    expect(await canRead(req,same)).toBe(false);
    expect(await author(req,same)).toBeNull();
    expect(await canRead(req,{...same,MCP_TOKEN:"y".repeat(48)})).toBe(true);
  }
});


import { manageFeedback, managesFeedback } from "../src/feedback";
it("vazbu schránky smí použít jen podepsaný vlastník v osobním režimu",async()=>{
  const inbox=vi.fn(async()=>({items:[]})),update=vi.fn(async()=>({body:{ok:true},status:200}));
  const admin={...env,ACCESS_WRITERS:person().email,ACCESS_OWNER_ONLY:"1",FEEDBACK_ADMIN:{inbox,update,unread:vi.fn(async()=>0)}};
  const signed=async(payload:object,init:RequestInit={})=>{
    const head=`${b64(JSON.stringify({alg:"RS256",kid:"k1"}))}.${b64(JSON.stringify(payload))}`;
    const sig=await crypto.subtle.sign("RSASSA-PKCS1-v1_5",keys.privateKey,new TextEncoder().encode(head));
    return new Request("https://hub/v1/feedback/inbox?filter=closed&before=8",{
      ...init,headers:{"Cf-Access-Jwt-Assertion":head+"."+b64(sig),...init.headers}});
  };
  for (const claims of [service(),{...person(),email:"cizi@example.com"},{...person(),sub:""},{...person(),aud:["jine"]}])
    expect((await manageFeedback(await signed(claims),admin)).status).toBe(403);
  const own=await signed(person());
  expect(await managesFeedback(own,{...admin,ACCESS_OWNER_ONLY:"0"})).toBe(false);
  expect(await managesFeedback(own,{...admin,FEEDBACK_ADMIN:undefined})).toBe(false);
  expect(await managesFeedback(await signed(person(),{headers:{authorization:"Bearer cizi"}}),admin)).toBe(false);
  expect(inbox).not.toHaveBeenCalled();
  expect(await (await manageFeedback(own,admin)).json()).toEqual({items:[]});
  expect(inbox).toHaveBeenCalledWith("closed",8);
  const values={id:1,revision:1,action:"contact"};
  for(const origin of ["https://cizi.invalid","https://hub"]){
    const req=await signed(person(),{method:"POST",headers:{origin,"X-Ops-Hub":"1","Content-Type":"application/json"},
      body:JSON.stringify(values)});
    expect((await manageFeedback(req,admin)).status).toBe(origin==="https://hub"?200:403);
  }
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(values);
});