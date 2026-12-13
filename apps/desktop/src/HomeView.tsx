// The home window: direct messages, friends, the open thread, and the
// pending and add-friend cards. Its state belongs to the window; this is
// only how it is drawn.

import { useRef, type Dispatch, type MutableRefObject, type ReactNode, type RefObject, type SetStateAction } from "react";
import ramenUrl from "./ramen.svg";
import type { Desk } from "./desk";
import { clock, handleOf, noteDays, openEmojiPanel } from "./format";
import { ChatBubbleIcon, CheckIcon, CloseIcon, PersonAddIcon, PersonSearchIcon, PhoneIcon, SendIcon, SmileIcon } from "./icons";
import type { Ask, ChatRow, Line, PersonCard } from "./model";
import { Avatar, NameLine, useOutside, usePresence } from "./ui";

export type HomeViewProps = {
  name: string;
  displayName: string;
  portrait: string;
  faces: Record<string, string>;
  desk: Desk;
  inbox: ChatRow[];
  active: string | null;
  online: Set<string>;
  typing: string[];
  lines: Line[];
  query: string;
  setQuery: (query: string) => void;
  draft: string;
  setDraft: (draft: string) => void;
  chatNote: string;
  asks: Ask[];
  foundPeople: PersonCard[];
  looking: boolean;
  friendNote: string;
  friendOpen: boolean;
  setFriendOpen: Dispatch<SetStateAction<boolean>>;
  pendingOpen: boolean;
  setPendingOpen: Dispatch<SetStateAction<boolean>>;
  friendQuery: string;
  setFriendQuery: (query: string) => void;
  transcriptRef: RefObject<HTMLDivElement>;
  stickTranscript: MutableRefObject<boolean>;
  focusThread: (who: string) => void;
  openFriend: (friend: { name: string; room: string }) => void;
  callFriend: (friendName: string, roomName?: string) => void;
  sendNote: (who: string, roomName: string) => void;
  sendFriendRequest: (foundName: string) => void;
  acceptAsk: (askName: string) => void;
  dismissAsk: (askName: string, direction: Ask["direction"]) => void;
  rail: ReactNode;
  settingsLayer: ReactNode;
  /** A call is going on behind this screen. */
  inCall: boolean;
  onReturnToCall: () => void;
};

export function HomeView(props: HomeViewProps) {
  const { name, displayName, portrait, faces, desk, inbox, active, online, typing, lines, query, setQuery, draft, setDraft, chatNote, asks, foundPeople, looking, friendNote, friendOpen, setFriendOpen, pendingOpen, setPendingOpen, friendQuery, setFriendQuery, transcriptRef, stickTranscript, focusThread, openFriend, callFriend, sendNote, sendFriendRequest, acceptAsk, dismissAsk, rail, settingsLayer, inCall, onReturnToCall } = props;
const pendingRef = useRef<HTMLDivElement>(null);
const friendRef = useRef<HTMLDivElement>(null);
const addRef = useRef<HTMLButtonElement>(null);
const pendingLayer = usePresence(pendingOpen);
const friendLayer = usePresence(friendOpen);
useOutside(pendingOpen, [pendingRef], () => setPendingOpen(false));
useOutside(friendOpen, [friendRef, addRef], () => setFriendOpen(false));
const needle = query.trim().toLowerCase().replace(/^@/, "");
const added = desk.friends.filter((friend) => friend.added);
const matchesPerson = (personName: string, shown?: string) => !needle || personName.toLowerCase().includes(needle) || (shown || "").toLowerCase().includes(needle) || handleOf(personName).includes(needle);
const friendRows = added.filter((friend) => matchesPerson(friend.name, friend.display));
const direct = added
  .map((friend) => {
    const saved = desk.threads.find((item) => item.name.toLowerCase() === friend.name.toLowerCase());
    const row = inbox.find((item) => item.name.toLowerCase() === friend.name.toLowerCase());
    const last = saved?.notes[saved.notes.length - 1];
    const author = last?.author || row?.from || "";
    const text = last?.text || row?.text || "";
    return {
      name: friend.name,
      display: friend.display || "",
      room: friend.room || saved?.room || "",
      text,
      at: Math.max(last?.at ?? 0, row?.at ?? 0),
      unread: friend.name === active ? 0 : row?.unread ?? 0,
      mine: author.toLowerCase() === name.trim().toLowerCase()
    };
  })
  .filter((item) => (item.text || item.unread > 0 || item.name === active) && matchesPerson(item.name, item.display))
  .sort((a, b) => b.at - a.at);
const selected = added.find((friend) => friend.name === active) ?? null;
const thread = selected ? desk.threads.find((item) => item.name.toLowerCase() === selected.name.toLowerCase()) : null;
const already = new Set(added.map((friend) => friend.name.toLowerCase()));
const waiting = new Set(asks.map((ask) => ask.name.toLowerCase()));
const suggestions = foundPeople.filter((person) => !already.has(person.username.toLowerCase()) && !waiting.has(person.username.toLowerCase()));
const received = asks.filter((ask) => ask.direction === "in");
const sent = asks.filter((ask) => ask.direction === "out");

return (
  <div className="app mock">
    {settingsLayer}
        <header className="topbar" data-tauri-drag-region>
          <span className="topbar-title"><ChatBubbleIcon size={16} /> Chat</span>
          {inCall ? (
            <button className="return-call" type="button" onClick={onReturnToCall}>
              <i className="live-dot" /> In a call · Return
            </button>
          ) : null}
        </header>
        <div className="shell">
          {rail}
          <main className="workspace">
              <div className="messages">
                <div className="chat-board">
                  <section className="dm-col">
                    <label className="search">
                      <PersonSearchIcon size={20} />
                      <input id="thread-search" placeholder="Find your friend" value={query} spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setQuery(event.target.value)} />
                    </label>
                    <hr className="dm-rule" />
                    <div className="thread-scroll">
                      <p className="dm-label">Direct Messages</p>
                      {needle && direct.length === 0 ? <p className="empty">No matches.</p> : null}
                      {direct.map((item) => {
                        const badge = item.unread > 0 ? (item.unread > 9 ? "9+" : String(item.unread)) : "";
                        const preview = item.text ? (item.mine ? `You: ${item.text}` : item.text) : "Start a conversation";
                        return (
                          <button className={`thread-row${item.name === selected?.name ? " active" : ""}`} type="button" key={item.name} onClick={() => focusThread(item.name)}>
                            <Avatar name={item.display || item.name} image={faces[item.name.toLowerCase()] || ""} />
                            <span className="thread-copy">
                              <strong>{item.display || item.name}</strong>
                              <span>{preview}</span>
                            </span>
                            {badge ? <span className="badge">{badge}</span> : null}
                          </button>
                        );
                      })}
                      <hr className="dm-rule" />
                      <p className="dm-label">Friends</p>
                      {needle && friendRows.length === 0 && (friendOpen || (suggestions.length === 0 && !looking)) ? <p className="empty">{!friendOpen && friendNote ? friendNote : "No matches."}</p> : null}
                      {friendRows.map((friend) => (
                        <button className="thread-row" type="button" key={friend.name} onClick={() => openFriend(friend)}>
                          <Avatar name={friend.display || friend.name} image={faces[friend.name.toLowerCase()] || ""} />
                          <span className="thread-copy"><NameLine display={friend.display} username={friend.name} /></span>
                        </button>
                      ))}
                      {friendOpen ? null : suggestions.map((hit) => (
                        <button className="thread-row" type="button" key={hit.username} onClick={() => sendFriendRequest(hit.username)}>
                          <Avatar name={hit.display || hit.username} image={hit.photo} />
                          <span className="thread-copy"><NameLine display={hit.display} username={hit.username} /></span>
                          <PersonAddIcon size={18} />
                        </button>
                      ))}
                    </div>
                    <div className="you dm-you">
                      <Avatar name={displayName || name || "You"} image={portrait} />
                      <NameLine display={displayName} username={name || "you"} />
                    </div>
                  </section>
                  <section className="thread-pane">
                    {selected ? (
                      <div className="thread-view pane-in" key={selected.name}>
                        <header className="thread-top">
                          <Avatar name={selected.display || selected.name} image={faces[selected.name.toLowerCase()] || ""} online={online.has(selected.name)} />
                          <span className="person-line">
                            <NameLine display={selected.display} username={selected.name} />
                          </span>
                          <span className="thread-tools">
                            <button className={lines.some((item) => item.name.toLowerCase() === selected.name.toLowerCase()) ? "live" : ""} type="button" aria-label={lines.some((item) => item.name.toLowerCase() === selected.name.toLowerCase()) ? `Join ${selected.name}` : `Call ${selected.name}`} onClick={() => {
                              const open = lines.find((item) => item.name.toLowerCase() === selected.name.toLowerCase());
                              callFriend(selected.name, open?.room || selected.room);
                            }}><PhoneIcon size={18} /></button>
                          </span>
                        </header>
                        <div className="transcript" ref={transcriptRef} onScroll={(event) => {
                          const node = event.currentTarget;
                          stickTranscript.current = node.scrollHeight - node.scrollTop - node.clientHeight < 160;
                        }}>
                          {(thread?.notes.length ?? 0) === 0 ? <p className="thread-start">This is the start of your conversation with {selected.display || selected.name}.</p> : noteDays(thread?.notes ?? []).map((group) => (
                            <div key={group.day}>
                              <div className="day"><span /><em>{group.day}</em><span /></div>
                              {group.notes.map((mail) => {
                                const mine = mail.author.trim().toLowerCase() === name.trim().toLowerCase();
                                const face = mine ? portrait : (faces[selected.name.toLowerCase()] || "");
                                const label = mine ? (displayName || name) : (selected.display || mail.author);
                                return (
                                  <article className={`bubble${mine ? " mine" : ""}`} key={mail.id}>
                                    {mine ? null : <Avatar name={label} image={face} small />}
                                    <div>
                                      <p>{mail.text}</p>
                                      <time>{clock(mail.at)}</time>
                                    </div>
                                    {mine ? <Avatar name={label} image={face} small /> : null}
                                  </article>
                                );
                              })}
                            </div>
                          ))}
                          {typing.some((person) => person.toLowerCase() === selected.name.toLowerCase()) ? (
                            <article className="bubble typing" aria-label={`${selected.name} is typing`}>
                              <Avatar name={selected.display || selected.name} image={faces[selected.name.toLowerCase()] || ""} small />
                              <div className="typing-dots"><i /><i /><i /></div>
                            </article>
                          ) : null}
                        </div>
                        <div className="composer">
                          {chatNote ? <p className="hint">{chatNote}</p> : null}
                          <form onSubmit={(event) => { event.preventDefault(); sendNote(selected.name, selected.room); }}>
                            <input id="composer-field" autoFocus aria-label={`Message ${selected.display || selected.name}`} placeholder={`Message to ${selected.display || selected.name}`} value={draft} spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setDraft(event.target.value)} />
                            <button className="emoji" type="button" aria-label="Add an emoji" onMouseDown={(event) => event.preventDefault()} onClick={openEmojiPanel}><SmileIcon size={18} /></button>
                            <button className="send" type="submit" aria-label="Send message" title="Send" disabled={!draft.trim()}><SendIcon size={18} /></button>
                          </form>
                        </div>
                      </div>
                    ) : (
                      <div className="home-empty pane-in">
                        <hr className="pane-rule" />
                        <div className="friend-tools">
                          <div className="pending-slot" ref={pendingRef}>
                            <button className={`pending-open${pendingOpen ? " open" : ""}`} type="button" aria-expanded={pendingOpen} onClick={() => { setFriendOpen(false); setPendingOpen((open) => !open); }}>
                              Pending
                              {asks.length > 0 ? <span className="badge">{asks.length > 9 ? "9+" : asks.length}</span> : null}
                            </button>
                            {pendingLayer.mounted ? (
                              <div className="pending-card pop down" data-state={pendingLayer.state} role="dialog" aria-label="Pending requests">
                                {friendNote ? <p className="pop-note">{friendNote}</p> : null}
                                <p className="pending-label">Received</p>
                                {received.length === 0 ? <p className="pending-none">No requests right now.</p> : null}
                                {received.map((ask) => (
                                  <div className="pending-row" key={`in-${ask.name}`}>
                                    <Avatar name={ask.display || ask.name} image={faces[ask.name.toLowerCase()] || ""} />
                                    <span>
                                      <NameLine display={ask.display} username={ask.name} />
                                    </span>
                                    <button type="button" aria-label={`Accept ${ask.name}`} onClick={() => acceptAsk(ask.name)}><CheckIcon size={16} /></button>
                                    <button type="button" aria-label={`Reject ${ask.name}`} onClick={() => dismissAsk(ask.name, "in")}><CloseIcon size={16} /></button>
                                  </div>
                                ))}
                                <hr />
                                <p className="pending-label">Sent</p>
                                {sent.length === 0 ? <p className="pending-none">You haven't sent any.</p> : null}
                                {sent.map((ask) => (
                                  <div className="pending-row" key={`out-${ask.name}`}>
                                    <Avatar name={ask.display || ask.name} image={faces[ask.name.toLowerCase()] || ""} />
                                    <span>
                                      <NameLine display={ask.display} username={ask.name} />
                                    </span>
                                    <button type="button" aria-label={`Cancel request to ${ask.name}`} onClick={() => dismissAsk(ask.name, "out")}><CloseIcon size={16} /></button>
                                  </div>
                                ))}
                              </div>
                            ) : null}
                          </div>
                          <button className={`add-friend${friendOpen ? " open" : ""}`} ref={addRef} type="button" aria-expanded={friendOpen} onClick={() => { setPendingOpen(false); setFriendOpen((open) => !open); }}>
                            <PersonAddIcon size={18} /> Add Friend
                          </button>
                        </div>
                        {friendLayer.mounted ? (
                          <div className="friend-pop pop down" data-state={friendLayer.state} ref={friendRef} role="dialog" aria-label="Search for a friend">
                            <label className="search">
                              <PersonSearchIcon size={20} />
                              <input autoFocus placeholder="Search for a friend" value={friendQuery} spellCheck={false} autoCorrect="off" autoCapitalize="off" onChange={(event) => setFriendQuery(event.target.value)} />
                            </label>
                            {suggestions.map((hit) => (
                              <div className="friend-hit" key={hit.username}>
                                <Avatar name={hit.display || hit.username} image={hit.photo} />
                                <NameLine display={hit.display} username={hit.username} />
                                <button type="button" aria-label={`Add ${hit.username}`} onClick={() => sendFriendRequest(hit.username)}><PersonAddIcon size={18} /></button>
                              </div>
                            ))}
                            {friendNote ? <p className="pop-note">{friendNote}</p> : null}
                            {looking ? <p className="pop-note searching">Searching…</p> : null}
                            {friendQuery.trim().replace(/^@/, "").length < 2 && !friendNote ? <p className="pop-note">Type at least two letters of a username.</p> : null}
                            {friendQuery.trim().replace(/^@/, "").length >= 2 && !looking && suggestions.length === 0 && !friendNote ? <p className="pop-note">No one matches that.</p> : null}
                          </div>
                        ) : null}
                        <div className="chat-empty">
                          <img src={ramenUrl} alt="" />
                          <p>Ramen may have originated from China. Scholars believe that “shina shoba” (“Chinese style” noodle soup) was imported to Japan between the 17th and 20th centuries.</p>
                        </div>
                      </div>
                    )}
                  </section>
                </div>
              </div>
          </main>
        </div>
      </div>
    );
}
