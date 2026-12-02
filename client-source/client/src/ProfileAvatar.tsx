import { useEffect, useState } from "react";
import { apiBase, getProfileAvatar } from "./api";
import type { Profile, Session } from "./types";

type Avatar = Awaited<ReturnType<typeof getProfileAvatar>>;

function initialColor(accent: string) {
  const [red, green, blue] = [1, 3, 5].map(start => {
    const channel = parseInt(accent.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.179 ? "#000" : "#fff";
}

// The server checks visibility for each viewer. Share concurrent reads for
// that credential only, and do not cache a previous authorization decision.
const pendingAvatars = new Map<string, Promise<Avatar>>();

function requestAvatar(scope: string, session: Session, userId: string): Promise<Avatar> {
  const pending = pendingAvatars.get(scope);
  if (pending) return pending;

  const request = getProfileAvatar(session, userId);
  pendingAvatars.set(scope, request);
  const clear = () => {
    if (pendingAvatars.get(scope) === request) pendingAvatars.delete(scope);
  };
  void request.then(clear, clear);
  return request;
}

export function ProfileAvatar({ session, userId, label, className = "avatar" }: {
  session: Session;
  userId: string;
  label: string;
  className?: string;
}) {
  const scope = JSON.stringify([apiBase(), session.token, userId]);
  const [loaded, setLoaded] = useState<{ scope: string; avatar: Avatar }>();

  useEffect(() => {
    let active = true;
    let version = 0;

    const load = (revalidate = false) => {
      const currentVersion = ++version;
      if (revalidate) setLoaded(undefined);

      const fetchAvatar = () => {
        if (!active || version !== currentVersion) return;
        void requestAvatar(scope, session, userId).then(avatar => {
          if (active && version === currentVersion) setLoaded({ scope, avatar });
        }, () => {
          if (active && version === currentVersion) setLoaded(undefined);
        });
      };
      // A read made before a visibility or friendship change cannot validate
      // the avatar again. Wait for it to finish before starting the next read.
      const previous = revalidate ? pendingAvatars.get(scope) : undefined;
      if (previous) void previous.then(fetchAvatar, fetchAvatar);
      else fetchAvatar();
    };

    const profileUpdated = (event: Event) => {
      const profile = (event as CustomEvent<Profile>).detail;
      if (profile?.user_id === userId) load(true);
    };
    const friendshipChanged = () => {
      if (userId !== session.userId) load(true);
    };
    const visible = () => {
      if (document.visibilityState === "visible") load(true);
    };

    setLoaded(undefined);
    load();
    window.addEventListener("akfes:profile-updated", profileUpdated);
    window.addEventListener("akfes:friendship-changed", friendshipChanged);
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      window.removeEventListener("akfes:profile-updated", profileUpdated);
      window.removeEventListener("akfes:friendship-changed", friendshipChanged);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [scope, session, userId]);

  const avatar = loaded?.scope === scope ? loaded.avatar : undefined;
  const accent = avatar && /^#[0-9a-f]{6}$/i.test(avatar.accent_color) ? avatar.accent_color : undefined;
  const initial = label[0]?.toUpperCase() || "?";
  return (
    <span className={`${className} profile-avatar`} style={{ background: accent, color: accent ? initialColor(accent) : "#fff" }}>
      {avatar?.avatar_data_url ? <img src={avatar.avatar_data_url} alt="" decoding="async" onError={() => {
        setLoaded(current => current === loaded ? undefined : current);
      }}/> : <span>{initial}</span>}
    </span>
  );
}
