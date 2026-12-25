import { t } from "@shared/l10n";
import { wrapRefName } from "@shared/ref-names";
import type {
  ChatSummary,
  CommonProject,
  MessageAttachment,
  MessageComment,
} from "@shared/types";
import { useEffect, useMemo, useRef, useState } from "react";
import { appStore, useAppSync } from "../../../../app-store";
import {
  EMPTY_DRAFT,
  nextAttachmentId,
  toPlainAttachment,
} from "../../../../chat-draft";
import { EMPTY_COMMENTS, toPlainComments } from "../../../../comment-draft";
import { pendingFromStoredAttachment } from "../../../../attachment-pick";
import type { RefillRequest } from "../../agent-session/agent-session-view/use-session-view";
import { newImageAnnotation } from "../../../../image-annotation-draft";
import { prepareAnnotatedSend } from "../../../../image-annotation-send";
import type { DraftAnnotationProps } from "../attachment-draft";
import { IconFolder } from "../../../icons";
import {
  ComposerCard,
  type ComposerDraftBinding,
  type ComposerHandle,
} from "../composer-card";
import { PendingComments } from "../pending-comments";
import { displayTitle } from "../relative-time";
import { RefPopup, type RefCandidate } from "../../../ref-popup";
import { useCaretPopupPosition } from "../../../../hooks/use-caret-popup-position";
import { usePromptPicker } from "../../../../hooks/use-prompt-picker";
import { useEmployeeMention } from "../../../../hooks/use-employee-mention";

/**
 * How long a post-send notice stays. Long enough to be read after the message
 * lands, short enough that it is gone before the boss types the next one (a line
 * still sitting there then reads as a warning about that message).
 */
const NOTICE_MS = 6000;

/**
 * `#query-to-the-caret`, anchored at the caret. Only recognised at the start of
 * the line or after whitespace, so a `#` inside a tag never opens a popup.
 *
 * `@` (employees) is the shared `useEmployeeMention`; `/` (custom prompts)
 * belongs to both composers and lives in `usePromptPicker`.
 */
const TASK_CHAT_TRIGGER_PATTERN = /(?:^|\s)#([^\s#]*)$/;

/**
 * One-shot "reset this composer" request, minted by the chat module right after
 * it created a new chat. It is deliberately not a bare counter: the `chatId`
 * pins which conversation the reset belongs to, and `seq` makes the reset a
 * single event the composer applies **at most once** and then acknowledges
 * (`onComposerResetApplied`), so an ordinary chat switch or a remount can never
 * replay it.
 */
export interface ComposerResetRequest {
  /** Chat the reset is for; applied only while that chat is the edited one. */
  chatId: number;
  /** Monotonic id of the request (`newChat()` bumps it per creation). */
  seq: number;
}

export interface ChatInputBarProps {
  disabled?: boolean;
  /** Chat whose draft this composer edits (drafts are per chat, on appStore). */
  chatId: number;
  /**
   * Pending "a new chat was just created" request: resets the composer's
   * transient UI and focuses the textarea. `null` (the default) leaves the
   * composer alone — switching chats must never reset anything.
   */
  composerReset?: ComposerResetRequest | null;
  /**
   * Called once the request in `composerReset` was applied (or dropped because
   * its chat is no longer the edited one), so the parent can clear it and a
   * later remount cannot replay it.
   */
  onComposerResetApplied?: (seq: number) => void;
  /**
   * Hand one message to the host. It may reject: a rejection means the message did
   * **not** land, and the composer then keeps the draft and the annotation batch
   * (retrying is one press of Send). Resolving is what clears them.
   */
  onSend: (
    text: string,
    attachments: MessageAttachment[],
    comments?: MessageComment[],
  ) => void | Promise<void>;
  /**
   * Whether the reference popups are offered (default `true`): `@` for an
   * employee and `#` for a task group this conversation created.
   *
   * An employee direct chat targets exactly one employee and spawns no task
   * groups of its own, so both references would be meaningless there; that
   * composer turns the popups off and `@` / `#` stay plain text.
   */
  mentions?: boolean;
  /**
   * Called after the composer wrote tags to the conversation (a common-project
   * pick). Lets the chat module refresh its tag candidates and paged list.
   */
  onTagsApplied?: (chatId: number) => void;
  /**
   * A withdrawn message handed back to the composer: its text, and the chips it
   * carried (same one-shot `token` contract as the agent-session composer's
   * `refill`). `token` makes withdrawing equal text twice a fresh request.
   */
  refill?: RefillRequest | null;
}

/**
 * The chat composer: the shared `ComposerCard` (chips, textarea, attach menu,
 * send button) bound to this chat's draft, plus everything only a chat message
 * needs.
 *
 * Chat-only here, in one place:
 * - the `@`-mention / `#`-task-group reference popup and its key/caret handling
 *   (a session send has no mention semantics);
 * - the common-project rows in the attach menu — they attach a folder **and**
 *   write the project's tags into the conversation (`chats:addTags`), which is
 *   a chat side effect; the agent-session composer passes no
 *   `attachMenuExtra`, so it simply never shows them;
 * - the one-shot "a new chat was created" reset/focus;
 * - the draft lives in `appStore.chatDrafts` (per chat), so a module switch
 *   never loses it.
 */
export function ChatInputBar({
  disabled = false,
  chatId,
  composerReset = null,
  onComposerResetApplied,
  onSend,
  onTagsApplied,
  mentions = true,
  refill = null,
}: ChatInputBarProps): React.JSX.Element {
  // The draft is per chat and lives on appStore so it survives the chat module
  // being unmounted on a module switch.
  const snap = useAppSync();
  const draft = snap.chatDrafts[chatId] ?? EMPTY_DRAFT;
  const { text, attachments } = draft;
  // Comments waiting for this send: they are part of the draft (frozen onto the
  // message when it is sent), so they live next to the text and the chips.
  const pendingComments = snap.chatComments[chatId] ?? EMPTY_COMMENTS;

  /**
   * Annotation of the draft's pictures. Bound to the chip id (not its position),
   * so removing an earlier chip can never move an annotation onto the wrong
   * picture; the attachment index is resolved once, when the batch is frozen.
   */
  const draftAnnotation = useMemo<DraftAnnotationProps>(
    () => ({
      comments: pendingComments,
      add: (attachmentId, attachmentName, mark, note) =>
        appStore.addChatComment(
          chatId,
          newImageAnnotation(
            { kind: "draft", attachmentId, attachmentName },
            mark,
            note,
          ),
        ),
      updateNote: (key, note) => {
        const id = Number(key);
        if (Number.isSafeInteger(id))
          appStore.updateChatComment(chatId, id, note);
      },
      remove: (key) => {
        const id = Number(key);
        if (Number.isSafeInteger(id)) appStore.removeChatComment(chatId, id);
      },
    }),
    [chatId, pendingComments],
  );

  const cardRef = useRef<ComposerHandle>(null);

  /**
   * A withdrawn message comes back here — its text and its attachment chips. The
   * textarea is uncontrolled (its DOM value is the source of truth), so the text
   * is written imperatively and mirrored into the draft, exactly like a paste
   * would; the chips are rebuilt from the metadata main handed back (the stored
   * message is already deleted, so this is their only remaining source). Done in
   * an effect so the writes happen after React commits, and guarded by `token` so
   * a re-render never repeats them.
   */
  const refillTokenRef = useRef(0);
  useEffect(() => {
    if (!refill || refill.token === refillTokenRef.current) return;
    refillTokenRef.current = refill.token;
    if (refill.text.length > 0) {
      cardRef.current?.setText(refill.text, refill.text.length);
    }
    if (refill.attachments.length > 0) {
      cardRef.current?.addAttachments(
        refill.attachments.map((attachment) =>
          pendingFromStoredAttachment(attachment),
        ),
      );
    }
  }, [refill]);

  // Common projects: loaded when the attach menu opens and rendered as flat
  // menu items alongside File / Folder / Conversation.
  const [projectsMenuOpen, setProjectsMenuOpen] = useState(false);
  const [projects, setProjects] = useState<CommonProject[]>([]);

  // `@` employees: shared with the ask card's answer fields (see
  // `useEmployeeMention`). `#` task groups stay chat-only, below.
  const mention = useEmployeeMention({
    enabled: mentions,
    readTarget: () => {
      const textarea = cardRef.current?.textarea() ?? null;
      return textarea === null
        ? null
        : {
            value: textarea.value,
            caret: textarea.selectionStart ?? textarea.value.length,
          };
    },
    writeTarget: (value, caret) => cardRef.current?.setText(value, caret),
  });

  // `#` task-group popup: one state says whether it is live, so it and the
  // `@` / `/` pickers can never be open at once (a single overlay slot, and
  // `ArrowDown` must move exactly one list).
  const [hashOpen, setHashOpen] = useState(false);
  const [hashQuery, setHashQuery] = useState("");
  const [hashIndex, setHashIndex] = useState(0);
  // Caret span of the typed `#query` token, replaced as a whole when a task
  // group is picked.
  const [hashSpan, setHashSpan] = useState({ start: 0, end: 0 });

  // `/` custom prompts: shared with the employee-session composer, so the two
  // composers cannot drift (see `usePromptPicker`). Only one popup can be open
  // — a `@` / `#` token and a leading `/` cannot match the same caret.
  const promptPicker = usePromptPicker(cardRef);
  // One overlay slot for all three triggers. `@` / `#` (reference popups) win
  // when open; otherwise the `/` prompt list may be showing — including in a
  // direct chat, where `mentions` is off.
  const overlayTrigger =
    mention.trigger ?? (hashOpen ? "#" : null) ?? promptPicker.trigger;
  const { panelStyle } = useCaretPopupPosition(
    () => cardRef.current?.textarea() ?? null,
    overlayTrigger !== null,
  );

  // Task groups of this conversation: loaded when the `#` popup opens (so a
  // group created since the last look is pickable without remounting the
  // composer, exactly like the common-project rows).
  const [taskChats, setTaskChats] = useState<ChatSummary[]>([]);
  const [taskChatsLoading, setTaskChatsLoading] = useState(false);
  useEffect(() => {
    if (!mentions || !hashOpen) return;
    let alive = true;
    setTaskChatsLoading(true);
    void imb.chats
      .taskGroups(chatId)
      .then((list) => {
        if (!alive) return;
        setTaskChats(list);
        setTaskChatsLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        // Defensive: a failed read leaves an empty list (the boss can still
        // type the reference by hand), and is reported rather than swallowed.
        console.error(
          "[chat-input-bar] task groups",
          err instanceof Error ? err.message : err,
        );
        setTaskChats([]);
        setTaskChatsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [mentions, hashOpen, chatId]);

  const hashCandidates = useMemo<RefCandidate[]>(() => {
    if (!hashOpen) return [];
    const q = hashQuery.toLowerCase().trim();
    // `#`: the task groups this conversation spawned, most recently active
    // first (main sorts them). The current chat can never be one of them —
    // main filters by `from_chat_id` — but the id check keeps a stale list from
    // offering the composer its own conversation.
    return taskChats
      .filter((chat) => chat.id !== chatId && chat.fromChatId !== null)
      .filter((chat) => q.length === 0 || chat.title.toLowerCase().includes(q))
      .map((chat) => ({
        kind: "taskChat" as const,
        id: chat.id,
        title: chat.title,
        participants: chat.participants,
        // Non-null for every task group; the fallback only keeps the avatar
        // rendering sane if that ever changes.
        fromChatId: chat.fromChatId ?? chatId,
      }));
  }, [hashOpen, hashQuery, taskChats, chatId]);
  // A brand-new chat resets the composer's transient UI and lands the caret in
  // the input. Only an explicit request does this: a plain `chatId` change (a
  // chat switch) must never reset anything, because the draft — text *and*
  // attachments — lives on appStore precisely so it survives switching chats.
  // The request is acknowledged after applying it, so remounting the composer
  // later in the same module mount cannot replay the focus/reset.
  //
  // Never clear any chat's draft here: doing that from an effect that also runs
  // on a `chatId` change is what used to lose the draft a chat switch was
  // supposed to keep (`composer-draft-lost-on-chat-switch.md`).
  const appliedResetSeqRef = useRef(0);
  useEffect(() => {
    if (!composerReset) return;
    if (composerReset.seq === appliedResetSeqRef.current) return;
    if (composerReset.chatId !== chatId) {
      // The selection already moved on: drop the request instead of applying it
      // to a chat the boss did not create (and never clear another chat's
      // draft on the way).
      onComposerResetApplied?.(composerReset.seq);
      return;
    }
    appliedResetSeqRef.current = composerReset.seq;
    // A fresh chat has no draft (its parent cleared it defensively); read the
    // store anyway so this stays correct if that ever changes. Writing the text
    // through the card also resets its transient UI (notice / open menu / drop
    // state) for the new draft identity.
    cardRef.current?.setText(appStore.chatDrafts[chatId]?.text ?? "");
    cardRef.current?.focus();
    onComposerResetApplied?.(composerReset.seq);
  }, [composerReset, chatId, onComposerResetApplied]);

  // Load the configured common projects whenever the attach menu opens, so a
  // Settings edit is picked up without remounting the composer. No projects →
  // no project items (and no leading separator) are rendered at all.
  useEffect(() => {
    if (!projectsMenuOpen) return;
    let alive = true;
    void imb.projects
      .list()
      .then((list) => {
        if (alive) setProjects(list);
      })
      .catch(() => {
        if (alive) setProjects([]);
      });
    return () => {
      alive = false;
    };
  }, [projectsMenuOpen]);

  /**
   * Apply a common project: attach its folder (deduped, capped like any other
   * attachment) and merge its tags into the conversation. Tags are written
   * immediately through the atomic `chats:addTags` (union), so the renderer
   * never has to read-modify-write the tag set.
   */
  const applyProject = async (project: CommonProject): Promise<void> => {
    const card = cardRef.current;
    card?.notify(null);
    const folder = project.folder;
    if (folder !== null) {
      const live = appStore.chatDrafts[chatId]?.attachments ?? [];
      const alreadyAttached = live.some(
        (item) =>
          item.attachment.kind === "folder" &&
          item.attachment.path === folder.path,
      );
      if (alreadyAttached) {
        card?.notify(t("Folder already attached."));
      } else {
        card?.addAttachments([
          {
            id: nextAttachmentId(),
            attachment: {
              name: folder.name,
              size: 0,
              type: "folder",
              path: folder.path,
              kind: "folder",
            },
          },
        ]);
      }
    }
    if (project.tags.length > 0) {
      try {
        await imb.chats.addTags(chatId, project.tags);
        onTagsApplied?.(chatId);
      } catch (err) {
        card?.notify(err instanceof Error ? err.message : String(err));
      }
    }
    card?.closeAttachMenu();
  };

  const send = (live: string): void => {
    const value = live.trim();
    // A comment-only send is legitimate: the comments themselves are the message.
    if (!value && attachments.length === 0 && pendingComments.length === 0) {
      return;
    }
    // Snapshot before clearing: baking is async, and the draft (chips, their
    // previews, the queued annotations) must not be read after it is gone.
    const plainAttachments = attachments.map((item) =>
      toPlainAttachment(item.attachment),
    );
    const draftAttachments = attachments.map((item) => ({
      id: item.id,
      attachment: toPlainAttachment(item.attachment),
    }));
    const pending = [...pendingComments];
    cardRef.current?.notify(null);
    void (async () => {
      // Annotated pictures are baked into marked copies first; a failed bake never
      // blocks the send (the coordinates still travel in `[Comments]`).
      const prepared = await prepareAnnotatedSend({
        chatId,
        attachments: plainAttachments,
        draftAttachments,
        pending,
      });
      try {
        // The frozen records are exactly the batch, with the batch's own ordinals.
        await onSend(
          value,
          prepared.attachments,
          prepared.comments ?? toPlainComments(pending),
        );
      } catch {
        // The message did not land: the draft, the chips and the batch stay exactly
        // as they were (the caller shows the reason), so one more press of Send
        // retries the whole thing. Losing annotations here is the one outcome this
        // feature must never have.
        return;
      }
      // Only once it landed: clear the per-chat draft and its queued comments (the
      // store revokes the attachments' preview URLs).
      cardRef.current?.clear();
      appStore.clearChatComments(chatId);
      if (prepared.warnings.length > 0) {
        // After the send, not before: it describes the picture that just went out
        // (unmarked, with its coordinates), so it must not scroll away with the
        // draft. No internal file name — the boss never saw one. It also clears
        // itself: a line left above an empty composer reads as a warning about the
        // *next* message.
        cardRef.current?.notify(
          t(
            "The marked copy could not be made, so the picture was sent as-is.",
          ),
        );
        window.setTimeout(() => cardRef.current?.notify(null), NOTICE_MS);
      }
    })();
  };

  /**
   * The `#` task-group popup's keys; `true` means the key was consumed. An
   * open list with no candidates consumes nothing but `Escape`, so `Enter`
   * still sends and every character is still typed.
   */
  const onHashKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ): boolean => {
    if (event.key === "Escape") {
      event.preventDefault();
      setHashOpen(false);
      return true;
    }
    if (hashCandidates.length === 0) return false;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHashIndex((i) => (i + 1) % hashCandidates.length);
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setHashIndex(
        (i) => (i - 1 + hashCandidates.length) % hashCandidates.length,
      );
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      const chosen = hashCandidates[hashIndex] ?? hashCandidates[0];
      if (chosen) insertHash(chosen);
      return true;
    }
    return false;
  };

  /**
   * Reference keys are handled before the card's Enter-to-send. `true` means
   * the key was consumed by the popup; the one popup that is open owns the key.
   */
  const onKeyDown = (
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ): boolean => {
    if (mention.trigger !== null) return mention.onKeyDown(event);
    if (hashOpen) return onHashKeyDown(event);
    return promptPicker.onKeyDown(event);
  };

  /** Open / close the `#` task-group popup for the token the caret sits in. */
  const checkHashTrigger = (val: string, cursor: number): void => {
    // A direct chat has no reference semantics: `#` stays plain text there
    // (the `/` prompt list lives in `usePromptPicker` and is offered anyway).
    if (!mentions) {
      setHashOpen(false);
      return;
    }
    const match = TASK_CHAT_TRIGGER_PATTERN.exec(val.slice(0, cursor));
    if (match === null) {
      setHashOpen(false);
      return;
    }
    // `match[0]` also contains the leading whitespace (or nothing at line
    // start); the token starts at the `#` itself.
    const atStart = (match.index ?? 0) + (match[0].startsWith("#") ? 0 : 1);
    setHashOpen(true);
    setHashQuery(match[1]);
    setHashSpan({ start: atStart, end: cursor });
    setHashIndex(0);
  };

  const onCaretMove = (): void => {
    mention.onCaretMove();
    const textarea = cardRef.current?.textarea() ?? null;
    if (textarea) {
      checkHashTrigger(textarea.value, textarea.selectionStart ?? 0);
    }
    promptPicker.onCaretMove();
  };

  /**
   * Replace the typed `#query` token with the task group's reference: its
   * title as an inline code span (`` `标题` ``, `shared/ref-names.ts`) plus a
   * trailing space unless the text already continues with whitespace.
   */
  const insertHash = (candidate: RefCandidate): void => {
    if (candidate.kind !== "taskChat") return;
    const card = cardRef.current;
    // The textarea is uncontrolled: the DOM owns the live value, so rebuild the
    // text from it rather than from the (possibly one frame stale) snapshot.
    const prevText = card?.textarea()?.value ?? text;
    const rest = prevText.slice(hashSpan.end);
    const tag =
      wrapRefName(displayTitle(candidate.title), candidate.id) +
      (/^\s/.test(rest) ? "" : " ");
    // Writing through the card updates both the DOM value and the draft.
    card?.setText(
      prevText.slice(0, hashSpan.start) + tag + rest,
      hashSpan.start + tag.length,
    );
    setHashOpen(false);
  };

  const binding: ComposerDraftBinding = {
    draft,
    storageChatId: chatId,
    setText: (value) => appStore.setChatDraftText(chatId, value),
    addAttachments: (items) => appStore.addChatDraftAttachments(chatId, items),
    removeAttachment: (index) =>
      appStore.removeChatDraftAttachment(chatId, index),
    clearDraft: () => appStore.clearChatDraft(chatId),
    // Live store read (never the snapshot): a cap re-check must see a chip that
    // an async add committed after this render.
    attachmentCount: () => appStore.chatDrafts[chatId]?.attachments.length ?? 0,
  };

  // Common projects behind a separator, below the icon rows. Nothing (not even
  // the separator) renders when none is configured.
  const attachMenuExtra =
    projects.length > 0 ? (
      <>
        <div className="imb-attach-popup-sep imb-menu-sep" role="separator" />
        {projects.map((project) => (
          <button
            key={project.id}
            type="button"
            role="menuitem"
            className="imb-attach-popup-item imb-menu-row"
            onClick={() => void applyProject(project)}
          >
            <IconFolder />
            <span className="imb-attach-project-name">{project.name}</span>
            {project.tags.length > 0 && (
              <span className="imb-attach-project-tags">
                {project.tags.map((tag) => `#${tag}`).join(" ")}
              </span>
            )}
          </button>
        ))}
      </>
    ) : null;

  return (
    <ComposerCard
      ref={cardRef}
      binding={binding}
      // The reference hints only where both are actually offered: an employee
      // direct chat keeps the plain prompt (it has no `@` / `#`).
      placeholder={
        mentions
          ? t(
              "Shift+Enter for new line. Type @ to mention an employee, # to reference a task chat, / for a custom prompt",
            )
          : t("What are your instructions? Type / for a custom prompt")
      }
      actionLabel={t("Send")}
      disabled={disabled}
      resetKey={chatId}
      onSend={send}
      attachMenuExtra={attachMenuExtra}
      attachMenuOpenChange={setProjectsMenuOpen}
      draftAnnotation={draftAnnotation}
      pendingComments={{
        count: pendingComments.length,
        node: (
          <PendingComments
            comments={pendingComments}
            onEdit={(id, note) => appStore.updateChatComment(chatId, id, note)}
            onRemove={(id) => appStore.removeChatComment(chatId, id)}
          />
        ),
      }}
      overlay={
        overlayTrigger !== null && panelStyle !== null ? (
          <RefPopup
            trigger={overlayTrigger}
            style={panelStyle}
            candidates={
              mention.trigger !== null
                ? mention.candidates
                : hashOpen
                  ? hashCandidates
                  : promptPicker.candidates
            }
            selectedIndex={
              mention.trigger !== null
                ? mention.index
                : hashOpen
                  ? hashIndex
                  : promptPicker.index
            }
            onSelect={(candidate) => {
              if (mention.trigger !== null) mention.insert(candidate);
              else if (hashOpen) insertHash(candidate);
              else promptPicker.insert(candidate);
            }}
            onHoverIndex={(index) => {
              if (mention.trigger !== null) mention.setIndex(index);
              else if (hashOpen) setHashIndex(index);
              else promptPicker.setIndex(index);
            }}
            loading={(hashOpen && taskChatsLoading) || promptPicker.loading}
          />
        ) : null
      }
      onKeyDown={onKeyDown}
      onTextChanged={(value, caret) => {
        mention.onTextChanged(value, caret);
        checkHashTrigger(value, caret);
        promptPicker.onTextChanged(value, caret);
      }}
      onCaretMove={onCaretMove}
    />
  );
}
