import test from "node:test";
import assert from "node:assert/strict";
import { verifiedSyncDevices, verifiedReceivingDevice } from "../src/device-sync.ts";

const key=id=>({device_id:id,device_public_key:"public",identity_public_key:"identity"});
const own=[key("current"),key("verified"),key("unverified"),key("changed")];
const trust={current:{status:"verified"},verified:{status:"verified"},unverified:{status:"unverified"},changed:{status:"changed"}};

test("ordinary text and file fan-out includes only manually verified other own devices",()=>{
  for(const kind of ["text","file"]){
    assert.deepEqual(verifiedSyncDevices(own,"current",trust,kind).map(k=>k.device_id),["verified"]);
  }
  for(const kind of ["secret_text","secret_file"]){
    assert.deepEqual(verifiedSyncDevices(own,"current",trust,kind),[]);
  }
});

test("incoming own-device history is opened only after the same verification as peer traffic",()=>{
  assert.equal(verifiedReceivingDevice([],own,trust,"verified").device_id,"verified");
  for(const id of ["unverified","changed","unknown"]){
    assert.throws(()=>verifiedReceivingDevice([],own,trust,id));
  }
  assert.throws(()=>verifiedReceivingDevice([],[],trust,"verified"));
});

test("the complete current group roster owns the available device keys",async()=>{
  const {coversParticipants,otherParticipants}=await import("../src/device-sync.ts");
  const members=["a","b","c"].map(user_id=>({user_id,username:user_id}));
  const peers=otherParticipants({type:"group",members},"a");
  assert.deepEqual(peers,members.slice(1));
  assert.equal(coversParticipants(peers,[key("b1")],{b1:"b"}),false);
  assert.equal(coversParticipants(peers,[key("b1"),key("c1"),key("old")],{b1:"b",c1:"c",old:"removed"}),false);
  assert.equal(coversParticipants(peers,[key("b1"),key("c1"),key("c2")],{b1:"b",c1:"c",c2:"c"}),true);
  assert.deepEqual(otherParticipants({type:"direct",peer:members[1]},"a"),[members[1]]);
  assert.deepEqual(otherParticipants({type:"group",members:[],peer:members[1]},"a"),[]);
  assert.equal(coversParticipants([],[],{}),false);
});
