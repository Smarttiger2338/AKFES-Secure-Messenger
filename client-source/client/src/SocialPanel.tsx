import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { acceptFriend, addServerMember, createGroup, createServer, createServerChannel, listConversations, listFriends, listServers, removeFriend, removeServerMember, requestFriend, searchUsers, updateServerMemberRole } from "./api";
import { secureRandomId } from "./secure-id";
import type { CommunityServer, Conversation, Friendship, Session, UserPublic } from "./types";
import { X } from "./Icons";
import "./community-manager.css";

export type CommunitySection = "friends" | "groups" | "servers";
const sections: { id: CommunitySection; label: string }[] = [
  { id: "friends", label: "친구" }, { id: "groups", label: "그룹방" }, { id: "servers", label: "서버" },
];

interface SocialPanelProps {
  initialSection?: CommunitySection;
  initialServerId?: string;
  initialAction?: "create-channel";
  onServerCreated?: (server: CommunityServer) => void;
  session: Session;
  open: boolean;
  onWorking: (busy:boolean) => void;
  onClose: () => void;
  onChanged: () => void;
  onViewProfile: (userId: string) => void;
  onCreated: (group: Conversation) => void;
}

const roleLabel=(role:string)=>role==="owner"?"소유자":role==="admin"?"관리자":"멤버";
const validName=(name:string)=>name.trim().length>0 && [...name.trim()].length<=80;
function canRemove(server:CommunityServer, target:{role:string; user_id:string}, ownId:string){
  if(target.role==="owner")return false;
  return target.user_id===ownId || server.role==="owner" || (server.role==="admin" && target.role==="member");
}

export function SocialPanel({session,open,onWorking,onClose,onChanged,onCreated,onViewProfile,
  initialSection,initialServerId,initialAction,onServerCreated}: SocialPanelProps) {
  const [section,setSection]=useState<CommunitySection>("friends");
  const [manageServerId,setManageServerId]=useState("");
  const [serversLoaded,setServersLoaded]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const [friends,setFriends]=useState<Friendship[]>([]);
  const [servers,setServers]=useState<CommunityServer[]>([]);
  const [query,setQuery]=useState("");
  const [results,setResults]=useState<UserPublic[]>([]);
  const [searched,setSearched]=useState(false);
  const [groupName,setGroupName]=useState("");
  const [serverName,setServerName]=useState("");
  const [channelNames,setChannelNames]=useState<Record<string,string>>({});
  const [memberSelections,setMemberSelections]=useState<Record<string,string>>({});
  const [selectedFriendIds,setSelectedFriendIds]=useState<string[]>([]);
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const working=useRef(false);
  const friendRevision=useRef(0);
  const serverRevision=useRef(0);
  const searchRevision=useRef(0);
  const createAttempts=useRef(new Map<string,{title:string;id:string}>());
  const [removing,setRemoving]=useState<{serverId:string; userId:string}|null>(null);
  const groupAttempt=useRef<{intent:string; id:string; createdId?:string}|null>(null);
  const opening=useRef<{serverId:string;changed:boolean}|null>(null);
  const live=useRef({session,onCreated,onChanged});
  useLayoutEffect(()=>{live.current={session,onCreated,onChanged}},[session,onCreated,onChanged]);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false}},[]);
  const knownGroup=Boolean(groupAttempt.current?.createdId);
  const accepted=useMemo(()=>friends.filter(f=>f.status==="accepted"),[friends]);
  const errorText=(error:unknown)=>String(error).replace(/^Error:\s*/,"");

  const refreshFriends=useCallback(async()=>{
    const revision=++friendRevision.current;
    try {
      const next=await listFriends(session);
      if(revision!==friendRevision.current)return;
      setFriends(next);
      const allowed=new Set(next.filter(f=>f.status==="accepted").map(f=>f.user.user_id));
      if(!groupAttempt.current?.createdId)setSelectedFriendIds(ids=>ids.filter(id=>allowed.has(id)));
    } catch(error) { if(revision===friendRevision.current)setNotice(errorText(error)) }
  },[session]);
  const refreshServers=useCallback(async()=>{
    const revision=++serverRevision.current;
    try {
      const next=await listServers(session);
      if(revision!==serverRevision.current)return;
      setServers(next);
      setServersLoaded(true);
      setRemoving(current=>{
        if(!current)return null;
        const server=next.find(item=>item.server_id===current.serverId);
        const member=server?.members.find(item=>item.user_id===current.userId);
        return server && member && canRemove(server,member,session.userId) ? current : null;
      });
    } catch(error) { if(revision===serverRevision.current)setNotice(errorText(error)) }
  },[session]);
  useLayoutEffect(()=>{
    if(!open)return;
    if(initialSection) {
      setSection(initialSection);
      setNotice("");
    }
    const element=dialog.current!;
    const opener=document.activeElement;
    element.showModal();
    return ()=>{
      element.close();
      if(opener instanceof HTMLElement && opener.isConnected)opener.focus({preventScroll:true});
    };
  },[open,initialSection]);
  useEffect(()=>{
    if(!open){setRemoving(null);return}
    const changed=(event:Event)=>{
      const id=(event as CustomEvent<{serverId?:string}>).detail?.serverId;
      if(opening.current && (!id||id===opening.current.serverId))opening.current.changed=true;
      void refreshServers();
    };
    void refreshFriends(); void refreshServers();
    window.addEventListener("akfes:friendship-changed",refreshFriends);
    window.addEventListener("focus",refreshFriends);
    window.addEventListener("focus",refreshServers);
    window.addEventListener("akfes:community-changed",changed);
    return ()=>{
      friendRevision.current++; serverRevision.current++; searchRevision.current++;
      window.removeEventListener("akfes:friendship-changed",refreshFriends);
      window.removeEventListener("focus",refreshFriends);
      window.removeEventListener("focus",refreshServers);
      window.removeEventListener("akfes:community-changed",changed);
    };
  },[open,refreshFriends,refreshServers]);

  async function action(work:()=>Promise<unknown>, message:string, friendship=false) {
    if(working.current)return;
    working.current=true; onWorking(true); setBusy(true); setNotice("");
    try {
      await work();
      if(!mounted.current)return;
      setNotice(message);
      if(friendship)window.dispatchEvent(new Event("akfes:friendship-changed"));
      else window.dispatchEvent(new Event("akfes:community-changed"));
      live.current.onChanged();
    } catch(error) { setNotice(errorText(error)) }
    finally { working.current=false; if(mounted.current){onWorking(false);setBusy(false)} }
  }
  async function find(event:React.FormEvent) {
    event.preventDefault();
    const username=query.trim();
    if(username.length<3)return;
    const revision=++searchRevision.current;
    try {
      const users=await searchUsers(username,session);
      if(revision===searchRevision.current){setResults(users);setSearched(true)}
    } catch(error) { if(revision===searchRevision.current)setNotice(errorText(error)) }
  }
  async function submitGroup(event:React.FormEvent) {
    event.preventDefault();
    const title=groupName.trim();
    const members=[...selectedFriendIds].sort();
    if(working.current||!title||[...title].length>80||!members.length||members.length>19)return;
    working.current=true; onWorking(true); setBusy(true); setNotice("");
    try {
      const intent=JSON.stringify([title,members]);
      if(groupAttempt.current?.intent!==intent)groupAttempt.current={intent,id:secureRandomId()};
      const attempt=groupAttempt.current;
      let group:Conversation|undefined;
      if(!attempt.createdId){
        group=await createGroup(title,members,session,attempt.id);
        attempt.createdId=group.conversation_id;
      }
      if(!mounted.current)return;
      const expected=new Set([session.userId,...members]);
      const matches=(room:Conversation|undefined)=>room?.conversation_id===attempt.createdId
        && room?.type==="group" && room.request_status==="accepted"
        && room.members?.length===expected.size && new Set(room.members.map(m=>m.user_id)).size===expected.size
        && room.members.every(member=>expected.has(member.user_id));
      if(!matches(group))group=(await listConversations(live.current.session)).find(item=>item.conversation_id===attempt.createdId);
      if(!group||!matches(group))throw new Error("그룹 참여자 목록을 확인하지 못했습니다.");
      if(!mounted.current)return;
      groupAttempt.current=null;setGroupName("");setSelectedFriendIds([]);
      live.current.onCreated(group);
    } catch(error) {
      if(mounted.current)setNotice(groupAttempt.current?.createdId?"그룹을 만들었습니다. 그룹 열기를 눌러 참여자 목록을 다시 확인하세요.":errorText(error));
    }
    finally { working.current=false; if(mounted.current){onWorking(false);setBusy(false)} }
  }
  function createCommunityItem(serverId?:string) {
    const scope=serverId??"new-server";
    const title=(serverId ? channelNames[serverId]||"" : serverName).trim();
    if(!validName(title))return;
    void action(async()=>{
      let attempt=createAttempts.current.get(scope);
      if(!attempt || attempt.title!==title){
        attempt={title,id:secureRandomId()};createAttempts.current.set(scope,attempt);
      }
      if(serverId){
        await createServerChannel(serverId,title,session,attempt.id);
        setChannelNames(names=>({...names,[serverId]:""}));
      } else {
        const created=await createServer(title,session,attempt.id);
        if(!mounted.current)return;
        setServerName("");
        setManageServerId(created.server_id);
        onServerCreated?.(created);
      }
      createAttempts.current.delete(scope);
    },serverId?"채널을 만들었습니다.":"서버와 일반 채널을 만들었습니다.");
  }
  async function openChannel(serverId:string,roomId:string){
    if(working.current)return;
    working.current=true;onWorking(true);setBusy(true);setNotice("");
    const request={serverId,changed:false};
    opening.current=request;
    try {
      const rooms=await listConversations(live.current.session);
      const room=rooms.find(item=>item.conversation_id===roomId && item.server_id===serverId
        && item.type==="channel" && item.request_status==="accepted" && item.members?.some(m=>m.user_id===session.userId));
      if(!mounted.current)return;
      if(request.changed)throw new Error("서버 멤버 목록이 바뀌었습니다. 채널을 다시 열어 주세요.");
      if(!room){window.dispatchEvent(new Event("akfes:community-changed"));live.current.onChanged();throw new Error("채널에 참여할 수 없습니다. 현재 서버 멤버인지 확인해 주세요.")}
      live.current.onCreated(room);
    } catch(error) { if(mounted.current)setNotice(errorText(error)) }
    finally { opening.current=null;working.current=false;if(mounted.current){onWorking(false);setBusy(false)} }
  }
  const removeServer=servers.find(server=>server.server_id===removing?.serverId);
  const removeMember=removeServer?.members?.find(member=>member.user_id===removing?.userId);
  const leaving=removeMember?.user_id===session.userId;
  const creatingServer=Boolean(onServerCreated && initialSection==="servers" && !initialServerId);
  const managedServer=initialServerId ? servers.find(s=>s.server_id===initialServerId)
    : servers.find(s=>s.server_id===manageServerId) ?? servers[0];
  function switchSection(next:CommunitySection) {
    setSection(next);setNotice("");setRemoving(null);
  }
  function close() {
    if(working.current)return;
    if(removing)setRemoving(null);else onClose();
  }
  if(!open)return null;
  return <dialog ref={dialog} className="device-modal social-modal community-manager" aria-label="친구, 그룹 및 서버"
    onCancel={event=>{event.preventDefault();close()}}>
    <header><strong>{creatingServer?"서버 만들기":initialServerId?"서버 관리":"커뮤니티"}</strong>
      <button type="button" disabled={busy} aria-label="닫기" onClick={close}><X size={20}/></button></header>
    {!initialServerId && !creatingServer && <div className="community-sections" role="group" aria-label="커뮤니티 메뉴">
      {sections.map(tab=><button type="button" key={tab.id} disabled={busy} aria-pressed={section===tab.id}
        onClick={()=>switchSection(tab.id)}>{tab.label}</button>)}
    </div>}
    <div className="community-manager-body" key={section}>
    {section==="friends" && <section className="social-section"><h3>친구 찾기</h3>
      <form className="social-inline" onSubmit={find}>
        <input aria-label="정확한 사용자 이름" placeholder="정확한 사용자 이름" value={query} onChange={e=>{searchRevision.current++;setQuery(e.target.value);setResults([]);setSearched(false)}}/>
        <button disabled={busy||query.trim().length<3}>찾기</button>
      </form>
      {searched&&!results.length&&<p role="status">일치하는 사용자가 없습니다.</p>}
      {results.map(user=>{
        const known=friends.find(f=>f.user.user_id===user.user_id);
        return <div className="social-row" key={user.user_id}><span>{user.nickname||user.username} <small>@{user.username}</small></span>
          {known ? <small>{known.status==="accepted"?"친구":known.status==="blocked"?"차단됨":known.incoming?"요청 받음":"수락 대기"}</small> :
            <button disabled={busy} onClick={()=>void action(()=>requestFriend(user.user_id,session),"친구 요청을 보냈습니다.",true)}>친구 요청</button>}
        </div>})}
      {friends.map(friend=><div className="social-row" key={friend.friendship_id}>
        <span>{friend.user.nickname||friend.user.username} <small>@{friend.user.username}</small></span>
        <span><small>{friend.status==="accepted"?"친구":friend.status==="blocked"?"차단됨":friend.incoming?"요청 받음":"수락 대기"}</small>
          {friend.status==="accepted" && <button type="button" disabled={busy} aria-label={`@${friend.user.username} 프로필 보기`} onClick={()=>onViewProfile(friend.user.user_id)}>프로필 보기</button>}
          {friend.status==="pending"&&friend.incoming&&<button disabled={busy} onClick={()=>void action(()=>acceptFriend(friend.friendship_id,session),"친구 요청을 수락했습니다.",true)}>수락</button>}
          <button disabled={busy} onClick={()=>void action(()=>removeFriend(friend.friendship_id,session),"친구 목록을 업데이트했습니다.",true)}>{friend.status==="pending"?(friend.incoming?"거절":"요청 취소"):"삭제"}</button>
        </span></div>)}
    </section>}
    {section==="groups" && <section className="social-section"><h3>그룹방 만들기</h3><form onSubmit={submitGroup}>
      <label className="community-title-field">그룹방 이름<input aria-label="그룹방 이름" value={groupName} disabled={busy||knownGroup} onChange={e=>setGroupName(e.target.value)} placeholder="그룹방 이름"/></label>
      {accepted.length===0 ? <p>그룹에 초대하려면 먼저 <button type="button" className="community-friends-link" onClick={()=>switchSection("friends")}>친구를 추가하세요</button>.</p> :
        <fieldset className="group-members"><legend>초대할 친구 · {selectedFriendIds.length}/19명</legend>{accepted.map(({user})=>
          <label key={user.user_id}><input type="checkbox" checked={selectedFriendIds.includes(user.user_id)} disabled={busy||knownGroup||(!selectedFriendIds.includes(user.user_id)&&selectedFriendIds.length>=19)}
            onChange={e=>{const checked=e.target.checked;setSelectedFriendIds(ids=>checked?[...ids,user.user_id]:ids.filter(id=>id!==user.user_id))}}/>
            {user.nickname||user.username} <small>@{user.username}</small></label>)}</fieldset>}
      <div className="social-inline">
        <button disabled={busy||!groupName.trim()||[...groupName.trim()].length>80||!selectedFriendIds.length}>{knownGroup?"그룹 열기":"선택한 친구로 만들기"}</button></div>
      {[...groupName.trim()].length>80&&<p role="status">그룹 이름은 80자까지 입력할 수 있습니다.</p>}
      {knownGroup&&<button type="button" disabled={busy} onClick={()=>{groupAttempt.current=null;setGroupName("");setSelectedFriendIds([]);setNotice("")}}>다른 그룹 만들기</button>}
    </form></section>}
    {section==="servers" && <section className="social-section">
      {!initialServerId && <><h3>{creatingServer?"서버 이름":"새 서버"}</h3>
      <form className="social-inline" onSubmit={event=>{event.preventDefault();createCommunityItem()}}>
        <input autoFocus={creatingServer} aria-label="새 서버 이름" placeholder="새 서버 이름" value={serverName} disabled={busy} onChange={e=>setServerName(e.target.value)}/>
        <button disabled={busy||!validName(serverName)}>서버 만들기</button>
      </form></>}
      {!creatingServer && !initialServerId && servers.length>1 && <label className="community-title-field">관리할 서버
        <select value={managedServer?.server_id ?? ""} disabled={busy} onChange={e=>{setManageServerId(e.target.value);setRemoving(null);setNotice("")}}>
          {servers.map(server=><option key={server.server_id} value={server.server_id}>{server.name}</option>)}
        </select></label>}
      {initialServerId && !managedServer && <p role="status">{serversLoaded ? "현재 참여 중인 서버에서 찾을 수 없습니다." : "서버 정보를 불러오는 중입니다."}</p>}
      {!creatingServer && managedServer && renderServer(managedServer)}
    </section>}
    {notice&&<p className="notice" role="status">{notice}</p>}
    </div>
    {removeServer&&removeMember&&canRemove(removeServer,removeMember,session.userId)&&
      <RemovalDialog name={removeServer.name} username={removeMember.username} leaving={leaving} busy={busy} notice={notice}
        onCancel={()=>setRemoving(null)} onConfirm={()=>void action(async()=>{
          await removeServerMember(removeServer.server_id,removeMember.user_id,session);setRemoving(null);
        },leaving?"서버에서 나왔습니다.":"서버 멤버를 내보냈습니다.")}/>}
  </dialog>;

  function renderServer(server:CommunityServer) {
    const id=server.server_id;
    const members=server.members||[];
    const invitations=accepted.filter(friend=>!members.some(m=>m.user_id===friend.user.user_id));
    const invitee=invitations.find(friend=>friend.user.user_id===memberSelections[id])?.user.user_id||"";
    return <section key={id} className="server-card" role="group" aria-label={`서버 ${server.name}`}>
      <div className="server-heading"><strong>{server.name}</strong><small>{server.member_count}명 · {roleLabel(server.role)}</small></div>
      <h4>텍스트 채널</h4>
      <div className="community-channels">{server.channels.map(channel=><button type="button" key={channel.conversation_id}
        disabled={busy} onClick={()=>void openChannel(id,channel.conversation_id)}># {channel.title}</button>)}</div>
      {(server.role==="owner"||server.role==="admin")&&(
        <form className="social-inline" onSubmit={event=>{event.preventDefault();createCommunityItem(id)}}>
          <input autoFocus={initialAction==="create-channel" && initialServerId===id} placeholder="새 채널 이름" aria-label="새 채널 이름" disabled={busy} value={channelNames[id]||""} onChange={e=>setChannelNames(names=>({...names,[id]:e.target.value}))}/>
          <button disabled={busy||!validName(channelNames[id]||"")}>채널 추가</button>
        </form>
      )}
      <h4>멤버</h4>
      <div className="server-members">{members.map(member=><div className="social-row" key={member.user_id}>
        <span>{member.nickname||member.username} <small>@{member.username} · {roleLabel(member.role)}</small></span>
        <span>{server.role==="owner"&&member.role!=="owner"&&<button type="button" disabled={busy}
          onClick={()=>void action(()=>updateServerMemberRole(id,member.user_id,member.role==="admin"?"member":"admin",session),
            member.role==="admin"?"관리자 권한을 해제했습니다.":"관리자로 지정했습니다.")}>{member.role==="admin"?"관리자 해제":"관리자 지정"}</button>}
        {canRemove(server,member,session.userId)&&<button type="button" disabled={busy} onClick={()=>{setNotice("");setRemoving({serverId:id,userId:member.user_id})}}>
          {member.user_id===session.userId?"나가기":"내보내기"}</button>}</span>
      </div>)}</div>
      {(server.role==="owner"||server.role==="admin")&&<>
        {invitations.length>0&&server.member_count<20&&<div className="social-inline">
          <select aria-label="초대할 친구" disabled={busy} value={invitee} onChange={e=>setMemberSelections(current=>({...current,[id]:e.target.value}))}>
            <option value="" disabled>친구 초대</option>{invitations.map(({user})=><option key={user.user_id} value={user.user_id}>{user.nickname||user.username} (@{user.username})</option>)}
          </select>
          <button type="button" disabled={busy||!invitee} onClick={()=>void action(async()=>{
            await addServerMember(id,invitee,session);setMemberSelections(current=>({...current,[id]:""}));
          },"서버에 친구를 추가했습니다.")}>추가</button>
        </div>}
      </>}
    </section>;
  }
}

function RemovalDialog({name,username,leaving,busy,notice,onCancel,onConfirm}: {
  name:string; username:string; leaving:boolean; busy:boolean; notice:string; onCancel:()=>void; onConfirm:()=>void;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const element=dialog.current!;
    const opener=document.activeElement;
    element.showModal();
    return ()=>{
      element.close();
      if(opener instanceof HTMLElement && opener.isConnected)opener.focus({preventScroll:true});
    };
  },[]);
  return <dialog ref={dialog} className="device-modal community-removal" role="alertdialog"
    aria-label={leaving?"서버 나가기":"멤버 내보내기"} onCancel={event=>{event.preventDefault();if(!busy)onCancel()}}>
    <h3>{leaving?"서버에서 나갈까요?":"멤버를 내보낼까요?"}</h3>
    <p>{leaving?`${name}의 모든 채널에서 나갑니다.`:`@${username}님이 ${name}의 모든 채널에서 나갑니다.`}</p>
    {notice && <p role="alert">{notice}</p>}
    <button autoFocus type="button" disabled={busy} onClick={onCancel}>취소</button>
    <button type="button" disabled={busy} onClick={onConfirm}>{leaving?"나가기":"내보내기"}</button>
  </dialog>;
}
