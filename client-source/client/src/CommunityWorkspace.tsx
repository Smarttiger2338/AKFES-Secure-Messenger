import { BrandMark } from "./BrandMark";
import { Hash, Plus, ShieldCheck, Sliders, UserCircle, UsersThree } from "./Icons";
import type { CommunityServer, Conversation } from "./types";
import "./community-workspace.css";

type RailServer = Pick<CommunityServer, "server_id" | "name">;

function ServerMark({ server }: { server: RailServer }) {
  const words = server.name.trim().split(/\s+/u);
  const letters = words.length > 1
    ? words.slice(0, 2).map(word => Array.from(word)[0]).join("")
    : Array.from(words[0]).slice(0, 2).join("");
  const tone = Array.from(server.server_id).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 5;
  return <span aria-hidden="true" className="space-server-mark" data-tone={tone}>{letters.toLocaleUpperCase()}</span>;
}

interface RailProps {
  servers: readonly RailServer[];
  activeServerId: string | null;
  unreadByServer?: ReadonlyMap<string, number>;
  onHome: () => void;
  onSelectServer: (id: string) => void;
  onCreateServer: () => void;
  onCommunity: () => void;
  onProfile: () => void;
  onDevices: () => void;
}

export function WorkspaceRail({
  servers, activeServerId, unreadByServer, onHome, onSelectServer, onCreateServer,
  onCommunity, onProfile, onDevices,
}: RailProps) {
  return <nav className="app-navigation workspace-rail" aria-label="주요 메뉴">
    <button className="space-home" type="button" aria-current={!activeServerId ? "page" : undefined}
      title="대화" onClick={onHome}><BrandMark/><span>대화</span></button>
    <div className="space-server-stack" role="group" aria-label="서버 목록">
      {servers.map(server => {
        const unread = unreadByServer?.get(server.server_id) ?? 0;
        return <button type="button" className="space-server" key={server.server_id}
          aria-current={activeServerId === server.server_id ? "page" : undefined}
          aria-label={`${server.name} 서버 열기`} aria-description={unread > 0 ? `안 읽은 메시지 ${unread}개` : undefined}
          title={server.name} onClick={() => onSelectServer(server.server_id)}>
          <ServerMark server={server}/><span className="space-server-name" aria-hidden="true">{server.name}</span>
          {unread > 0 && <i className="space-unread-dot" aria-hidden="true"/>}
        </button>;
      })}
      <button type="button" className="space-add-server" aria-label="서버 만들기" title="서버 만들기" onClick={onCreateServer}>
        <Plus size={19}/><span aria-hidden="true">서버 추가</span>
      </button>
    </div>
    <div className="space-utilities">
      <button type="button" title="커뮤니티" onClick={onCommunity}><UsersThree size={21}/><span>커뮤니티</span></button>
      <button type="button" className="nav-profile" title="프로필" onClick={onProfile}><UserCircle size={21}/><span>프로필</span></button>
      <button type="button" title="보안" onClick={onDevices}><ShieldCheck size={21}/><span>보안</span></button>
    </div>
  </nav>;
}

interface ChannelsProps {
  server: Pick<CommunityServer, "name" | "role" | "member_count">;
  channels: readonly Conversation[];
  selectedId: string | null;
  onSelect: (channel: Conversation) => void;
  onManage: () => void;
  onAddChannel?: () => void;
}

export function ServerChannelList({ server, channels, selectedId, onSelect, onManage, onAddChannel }: ChannelsProps) {
  return <section className="space-channels" aria-label={`${server.name} 서버`}>
    <header className="space-channel-label"><h2 id="space-channel-title">텍스트 채널</h2>
      <button type="button" className="space-heading-action" aria-label="서버 관리" title="서버 관리" onClick={onManage}><Sliders size={17}/></button>
      {onAddChannel && (server.role === "owner" || server.role === "admin") &&
        <button type="button" className="space-heading-action" aria-label="채널 만들기" title="채널 만들기" onClick={onAddChannel}><Plus size={18}/></button>}
    </header>
    <nav className="space-channel-list" aria-labelledby="space-channel-title">
      {channels.length === 0 && <p className="space-channel-empty">아직 채널이 없습니다.</p>}
      {channels.map(channel => {
        const active = channel.conversation_id === selectedId;
        const title = channel.title || "채널";
        return <button type="button" key={channel.conversation_id} aria-label={`# ${title}`}
          aria-current={active ? "page" : undefined} data-unread={channel.unread_count > 0}
          aria-description={channel.unread_count > 0 ? `안 읽은 메시지 ${channel.unread_count}개` : undefined}
          title={title} onClick={() => onSelect(channel)}>
          <Hash size={18}/><bdi>{title}</bdi>
          {channel.unread_count > 0 && <span className="space-channel-unread" aria-hidden="true">{channel.unread_count > 99 ? "99+" : channel.unread_count}</span>}
        </button>;
      })}
    </nav>
  </section>;
}
