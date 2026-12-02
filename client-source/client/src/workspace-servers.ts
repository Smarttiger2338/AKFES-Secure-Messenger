import type { CommunityServer, Conversation } from "./types";

type WorkspaceServer = Pick<CommunityServer, "server_id" | "name" | "role" | "member_count" | "channels">;
const byName = new Intl.Collator("ko", { numeric: true, sensitivity: "base" });

// The inbox response already contains the current membership and unread counts
// for every channel. Navigation uses that same snapshot as the message pane.
export function workspaceServers(rooms: Conversation[], userId: string | undefined): WorkspaceServer[] {
  const servers = new Map<string, WorkspaceServer>();
  for (const room of rooms) {
    if (room.type !== "channel" || !room.server_id || room.request_status !== "accepted") continue;
    const members = room.members ?? [];
    const member = members.find(person => person.user_id === userId);
    if (!member) continue;
    let server = servers.get(room.server_id);
    if (!server) {
      server = {
        server_id: room.server_id, name: room.server_name || "서버",
        role: member.role === "owner" || member.role === "admin" ? member.role : "member",
        member_count: members.length, channels: [],
      };
      servers.set(room.server_id, server);
    }
    server.channels.push(room);
  }
  for (const server of servers.values()) {
    server.channels.sort((a, b) => Number(b.title === "일반") - Number(a.title === "일반")
      || byName.compare(a.title || "", b.title || "") || a.conversation_id.localeCompare(b.conversation_id));
  }
  return [...servers.values()].sort((a, b) => byName.compare(a.name, b.name) || a.server_id.localeCompare(b.server_id));
}
