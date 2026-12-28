import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type {
  ChallengeFileInput,
  GetChallengeArgsInput,
  ChallengeResultInput,
} from "@pkcprotocol/pkc-js/dist/node/community/types.js";
import type { DecryptedChallengeRequestMessageTypeWithCommunityAuthor } from "@pkcprotocol/pkc-js/dist/node/pubsub-messages/types.js";
import {
  DEFAULT_ERROR,
  optionInputs,
  parseOptions,
  type ParsedOptions,
} from "./schema.js";

const type = "text/plain";
const description =
  "Reject exact text reposts with Robot9000-style escalating temporary bans.";
const STATE_VERSION = 1;
// getChallenge() runs before the publication is stored, and pkc-js offers no
// hook to confirm or roll back. An allowed text is therefore only reserved for
// its author long enough to cover answering other challenges and the node
// storing the comment or refreshing an edit; after that the comments database
// is the only record of what was posted.
const ORIGINAL_RESERVATION_SECONDS = 10 * 60;

const OriginalEntrySchema = z
  .object({
    firstSeenAt: z.number().int().nonnegative(),
    lastSeenAt: z.number().int().nonnegative(),
    normalizedLength: z.number().int().nonnegative(),
    authorKey: z.string().optional(),
  })
  .strict();

const AuthorPenaltySchema = z
  .object({
    transgressions: z.number().int().nonnegative(),
    lastTransgressionAt: z.number().int().nonnegative(),
    banExpiresAt: z.number().int().nonnegative().optional(),
  })
  .strict();

const CommunityStateSchema = z
  .object({
    originals: z.record(z.string(), OriginalEntrySchema),
    authors: z.record(z.string(), AuthorPenaltySchema),
  })
  .strict();

const StateFileSchema = z
  .object({
    version: z.literal(STATE_VERSION),
    communities: z.record(z.string(), CommunityStateSchema),
  })
  .strict();

type OriginalEntry = z.infer<typeof OriginalEntrySchema>;
type AuthorPenalty = z.infer<typeof AuthorPenaltySchema>;
type CommunityState = z.infer<typeof CommunityStateSchema>;
type StateFile = z.infer<typeof StateFileSchema>;
type ChallengeRequest = DecryptedChallengeRequestMessageTypeWithCommunityAuthor;

type PublicationTarget =
  | {
      kind: "comment";
      rawText: string;
      authorKey?: string;
      excludeCid?: string;
    }
  | {
      kind: "content-edit";
      rawText: string;
      authorKey?: string;
      excludeCid?: string;
    };

type R9kViolation =
  | "active-ban"
  | "missing-author"
  | "missing-text"
  | "unicode"
  | "too-short"
  | "duplicate";

const stateQueues = new Map<string, Promise<unknown>>();

type SqliteStatement = {
  all: (...params: unknown[]) => unknown[];
};

type SqliteDatabase = {
  prepare: (query: string) => SqliteStatement;
};

type ExistingCommentRow = {
  cid?: string;
  title?: string | null;
  content?: string | null;
  editContent?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const nowSeconds = () => Math.floor(Date.now() / 1000);

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error;

const expandPath = (path: string) => {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(path);
};

const createEmptyState = (): StateFile => ({
  version: STATE_VERSION,
  communities: {},
});

const getCommunityState = (
  state: StateFile,
  communityKey: string,
): CommunityState => {
  state.communities[communityKey] ??= {
    originals: {},
    authors: {},
  };
  return state.communities[communityKey];
};

const readState = async (statePath: string): Promise<StateFile> => {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = StateFileSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) {
      throw new Error(`Invalid Robot9000 state file: ${parsed.error.message}`);
    }
    return parsed.data;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT")
      return createEmptyState();
    throw error;
  }
};

const writeState = async (statePath: string, state: StateFile) => {
  await mkdir(dirname(statePath), { recursive: true });
  const temporaryPath = `${statePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporaryPath, statePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

const withState = async <T>(
  statePath: string,
  task: (state: StateFile) => Promise<T>,
): Promise<T> => {
  const previous = stateQueues.get(statePath) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const state = await readState(statePath);
      const result = await task(state);
      await writeState(statePath, state);
      return result;
    });
  const queued = run.catch(() => undefined);
  stateQueues.set(statePath, queued);

  try {
    return await run;
  } finally {
    if (stateQueues.get(statePath) === queued) {
      stateQueues.delete(statePath);
    }
  }
};

export const normalizeRobot9000Text = (
  text: string,
  { stripBacklinks }: Pick<ParsedOptions, "stripBacklinks">,
) => {
  const withoutBacklinks = stripBacklinks
    ? text.replace(/(^|\s)>>\d+\b/g, " ")
    : text;
  return withoutBacklinks.replace(/\s+/g, " ").trim();
};

const hasNonAscii = (text: string) => /[^\x00-\x7F]/.test(text);

const makeError = (options: ParsedOptions, message: string) =>
  `${options.error || DEFAULT_ERROR} ${message}`;

const formatTimestamp = (timestamp: number) =>
  new Date(timestamp * 1000).toISOString();

const reject = (
  options: ParsedOptions,
  message: string,
): ChallengeResultInput => ({
  success: false,
  error: makeError(options, message),
});

const allow = (): ChallengeResultInput => ({ success: true });

const getRequestText = (
  request: ChallengeRequest,
): PublicationTarget | undefined => {
  if (isRecord(request.comment)) {
    const { comment } = request;
    const parts = [
      stringValue(comment.title),
      stringValue(comment.content),
    ].filter((part): part is string => part !== undefined);
    return {
      kind: "comment",
      rawText: parts.join("\n"),
      authorKey: getAuthorKey(comment),
      excludeCid: stringValue(comment.cid),
    };
  }

  if (
    isRecord(request.commentEdit) &&
    typeof request.commentEdit.content === "string"
  ) {
    return {
      kind: "content-edit",
      rawText: request.commentEdit.content,
      authorKey: getAuthorKey(request.commentEdit),
      excludeCid: stringValue(request.commentEdit.commentCid),
    };
  }

  return undefined;
};

const getAuthorKey = (publication: Record<string, unknown>) => {
  if (isRecord(publication.author)) {
    const address = stringValue(publication.author.address);
    if (address) return `author-address:${address}`;

    const publicKey = stringValue(publication.author.publicKey);
    if (publicKey) return `author-public-key:${publicKey}`;
  }

  if (isRecord(publication.signature)) {
    const publicKey = stringValue(publication.signature.publicKey);
    if (publicKey) return `signature-public-key:${publicKey}`;
  }

  return undefined;
};

const decayPenalty = (
  penalty: AuthorPenalty | undefined,
  now: number,
  intervalSeconds: number,
): AuthorPenalty | undefined => {
  if (!penalty) return undefined;

  const activeBan =
    typeof penalty.banExpiresAt === "number" && penalty.banExpiresAt > now;
  if (intervalSeconds === 0 || penalty.transgressions === 0) {
    return activeBan ? penalty : { ...penalty, banExpiresAt: undefined };
  }

  const elapsed = Math.max(0, now - penalty.lastTransgressionAt);
  const decayCount = Math.floor(elapsed / intervalSeconds);
  if (decayCount === 0)
    return activeBan ? penalty : { ...penalty, banExpiresAt: undefined };

  const transgressions = Math.max(0, penalty.transgressions - decayCount);
  if (transgressions === 0 && !activeBan) return undefined;

  return {
    transgressions,
    lastTransgressionAt:
      penalty.lastTransgressionAt + decayCount * intervalSeconds,
    banExpiresAt: activeBan ? penalty.banExpiresAt : undefined,
  };
};

const getPenaltySeconds = (transgressions: number, options: ParsedOptions) => {
  const penaltySeconds = options.penaltyBaseSeconds ** transgressions;
  if (options.maxPenaltySeconds !== undefined)
    return Math.min(penaltySeconds, options.maxPenaltySeconds);
  return penaltySeconds;
};

const registerViolation = ({
  communityState,
  authorKey,
  now,
  options,
}: {
  communityState: CommunityState;
  authorKey: string;
  now: number;
  options: ParsedOptions;
}) => {
  const decayed = decayPenalty(
    communityState.authors[authorKey],
    now,
    options.transgressionDecayIntervalSeconds,
  );
  const transgressions = (decayed?.transgressions ?? 0) + 1;
  const penaltySeconds = getPenaltySeconds(transgressions, options);
  const banExpiresAt = now + penaltySeconds;

  communityState.authors[authorKey] = {
    transgressions,
    lastTransgressionAt: now,
    banExpiresAt,
  };

  return { transgressions, penaltySeconds, banExpiresAt };
};

const getViolationMessage = ({
  violation,
  normalizedLength,
  minimumOriginalContentLength,
  banExpiresAt,
  penaltySeconds,
  transgressions,
}: {
  violation: R9kViolation;
  normalizedLength?: number;
  minimumOriginalContentLength?: number;
  banExpiresAt?: number;
  penaltySeconds?: number;
  transgressions?: number;
}) => {
  if (violation === "active-ban") {
    return `You are temporarily banned from posting until ${formatTimestamp(banExpiresAt ?? 0)}.`;
  }
  if (violation === "missing-author") {
    return "The author identity could not be verified for Robot9000 enforcement.";
  }
  if (violation === "missing-text") {
    return "Posts require text.";
  }
  if (violation === "unicode") {
    return "Unicode is not allowed on this board.";
  }
  if (violation === "too-short") {
    return `Posts require at least ${minimumOriginalContentLength ?? 0} original text characters after normalization; this post has ${normalizedLength ?? 0}.`;
  }

  const penalty =
    penaltySeconds === 1 ? "1 second" : `${penaltySeconds ?? 0} seconds`;
  return `Exact repost detected. Temporary ban: ${penalty} (transgression ${transgressions ?? 0}).`;
};

const isSqliteDatabase = (value: unknown): value is SqliteDatabase =>
  isRecord(value) && typeof value.prepare === "function";

const getCommunityDatabase = (community: unknown) => {
  if (!isRecord(community) || !isRecord(community._dbHandler)) return undefined;
  const db = community._dbHandler._db;
  return isSqliteDatabase(db) ? db : undefined;
};

const isExistingCommentRow = (row: unknown): row is ExistingCommentRow =>
  isRecord(row) &&
  (row.cid === undefined || typeof row.cid === "string") &&
  (row.title === undefined ||
    row.title === null ||
    typeof row.title === "string") &&
  (row.content === undefined ||
    row.content === null ||
    typeof row.content === "string");

const getStoredCommentText = (row: ExistingCommentRow) =>
  [row.title ?? undefined, row.content ?? undefined]
    .filter((part): part is string => part !== undefined)
    .join("\n");

// A comment counts with its original text and, once the author edited it,
// with the edited text that commentUpdates.edit.content now shows. The edited
// and original content also count without the title, because a content edit
// request carries only the content.
const getStoredCommentTexts = (row: ExistingCommentRow) => {
  const texts = [getStoredCommentText(row)];
  if (row.title && typeof row.content === "string") texts.push(row.content);
  if (typeof row.editContent === "string") {
    texts.push(getStoredCommentText({ ...row, content: row.editContent }));
    if (row.title) texts.push(row.editContent);
  }
  return texts;
};

// Comments waiting for approval count: approving them clears pendingApproval,
// so they would otherwise become duplicates. Disapproved comments are purged
// or marked approved = 0, which frees their text.
const queryExistingCommentRows = (
  db: SqliteDatabase,
  excludeCid: string | undefined,
) =>
  db
    .prepare(
      `
      SELECT c.cid, c.title, c.content,
        json_extract(cu.edit, '$.content') AS editContent
      FROM comments c
      LEFT JOIN commentUpdates cu ON cu.cid = c.cid
      WHERE (? IS NULL OR c.cid != ?)
        AND COALESCE(cu.approved, 1) != 0
        AND (cu.removed IS NULL OR cu.removed IS NOT 1)
        AND (
            cu.edit IS NULL
            OR json_extract(cu.edit, '$.deleted') IS NULL
            OR json_extract(cu.edit, '$.deleted') != 1
        )
      ORDER BY c.rowid ASC
      `,
    )
    .all(excludeCid ?? null, excludeCid ?? null)
    .filter(isExistingCommentRow);

const communityDatabaseHasOriginal = ({
  db,
  target,
  normalizedText,
  options,
}: {
  db: SqliteDatabase;
  target: PublicationTarget;
  normalizedText: string;
  options: ParsedOptions;
}) =>
  queryExistingCommentRows(db, target.excludeCid).some((row) =>
    getStoredCommentTexts(row).some(
      (text) => normalizeRobot9000Text(text, options) === normalizedText,
    ),
  );

const isReservationActive = (entry: OriginalEntry, now: number) =>
  entry.firstSeenAt + ORIGINAL_RESERVATION_SECONDS > now;

const pruneExpiredReservations = (
  communityState: CommunityState,
  now: number,
) => {
  for (const [hash, entry] of Object.entries(communityState.originals)) {
    if (!isReservationActive(entry, now)) delete communityState.originals[hash];
  }
};

const checkOriginality = async ({
  target,
  communityKey,
  db,
  options,
  log,
}: {
  log: GetChallengeArgsInput["log"];
  target: PublicationTarget;
  communityKey: string;
  db: SqliteDatabase;
  options: ParsedOptions;
}): Promise<ChallengeResultInput> => {
  const normalizedText = normalizeRobot9000Text(target.rawText, options);
  const statePath = expandPath(options.statePath);
  const now = nowSeconds();

  return withState(statePath, async (state) => {
    const communityState = getCommunityState(state, communityKey);
    pruneExpiredReservations(communityState, now);

    if (!target.authorKey) {
      log("Rejected publication with missing author");
      return reject(
        options,
        getViolationMessage({ violation: "missing-author" }),
      );
    }

    const currentPenalty = decayPenalty(
      communityState.authors[target.authorKey],
      now,
      options.transgressionDecayIntervalSeconds,
    );
    if (currentPenalty) {
      communityState.authors[target.authorKey] = currentPenalty;
    } else {
      delete communityState.authors[target.authorKey];
    }

    if (currentPenalty?.banExpiresAt && currentPenalty.banExpiresAt > now) {
      log(
        `Rejected publication during active ban, expires ${currentPenalty.banExpiresAt}`,
      );
      return reject(
        options,
        getViolationMessage({
          violation: "active-ban",
          banExpiresAt: currentPenalty.banExpiresAt,
        }),
      );
    }

    const violation = getTextViolation({
      rawText: target.rawText,
      normalizedText,
      options,
    });
    if (violation) {
      const penalty = registerViolation({
        communityState,
        authorKey: target.authorKey,
        now,
        options,
      });
      log(
        `Rejected ${violation}, transgression ${penalty.transgressions}, ban expires ${penalty.banExpiresAt}`,
      );
      return reject(
        options,
        `${getViolationMessage({
          violation,
          normalizedLength: normalizedText.length,
          minimumOriginalContentLength: options.minimumOriginalContentLength,
        })} Temporary ban: ${penalty.penaltySeconds} seconds (transgression ${penalty.transgressions}).`,
      );
    }

    const normalizedHash = sha256(normalizedText);
    const reservation = communityState.originals[normalizedHash];
    if (communityDatabaseHasOriginal({ db, target, normalizedText, options })) {
      const penalty = registerViolation({
        communityState,
        authorKey: target.authorKey,
        now,
        options,
      });
      log(
        `Rejected duplicate, transgression ${penalty.transgressions}, ban expires ${penalty.banExpiresAt}`,
      );
      return reject(
        options,
        getViolationMessage({
          violation: "duplicate",
          penaltySeconds: penalty.penaltySeconds,
          transgressions: penalty.transgressions,
          banExpiresAt: penalty.banExpiresAt,
        }),
      );
    }

    // An abandoned request must not let one author impose a ban on another.
    // Only the database can confirm a repost. A pending collision still waits.
    if (reservation && reservation.authorKey !== target.authorKey) {
      log("Rejected text reserved by another pending publication");
      return reject(
        options,
        "Another publication with this text is pending. Try again later.",
      );
    }

    communityState.originals[normalizedHash] = {
      firstSeenAt: reservation?.firstSeenAt ?? now,
      lastSeenAt: now,
      normalizedLength: normalizedText.length,
      authorKey: target.authorKey,
    };

    return allow();
  });
};

const getTextViolation = ({
  rawText,
  normalizedText,
  options,
}: {
  rawText: string;
  normalizedText: string;
  options: ParsedOptions;
}): R9kViolation | undefined => {
  if (options.requireText && rawText.trim().length === 0) return "missing-text";
  if (options.blockUnicode && hasNonAscii(rawText)) return "unicode";
  if (normalizedText.length < options.minimumOriginalContentLength)
    return "too-short";
  return undefined;
};

const getCommunityKey = (community: unknown) => {
  if (!isRecord(community)) return "unknown-community";
  return (
    stringValue(community.address) ??
    stringValue(community.name) ??
    stringValue(community.title) ??
    "unknown-community"
  );
};

const getChallenge = async ({
  challengeRequestMessage,
  community,
  challengeSettings,
  log,
}: {
  log: GetChallengeArgsInput["log"];
  challengeRequestMessage: ChallengeRequest;
  community: unknown;
  challengeSettings: unknown;
}): Promise<ChallengeResultInput> => {
  const parsedOptions = parseOptions(challengeSettings);
  if (!parsedOptions.success) {
    log("Rejected publication with invalid options");
    return {
      success: false,
      error: `${DEFAULT_ERROR} Invalid options: ${parsedOptions.error.message}`,
    };
  }

  const target = getRequestText(challengeRequestMessage);
  if (!target) return allow();

  const db = getCommunityDatabase(community);
  if (!db) {
    log("Community database unavailable");
    return reject(
      parsedOptions.data,
      "Robot9000 community database is unavailable.",
    );
  }

  try {
    return await checkOriginality({
      target,
      communityKey: getCommunityKey(community),
      db,
      options: parsedOptions.data,
      log,
    });
  } catch (error) {
    const code =
      isNodeError(error) &&
      typeof error.code === "string" &&
      /^[A-Z0-9_]{2,40}$/.test(error.code)
        ? ` (${error.code})`
        : "";
    log(`Robot9000 state unavailable${code}`);
    return reject(parsedOptions.data, "Robot9000 state unavailable.");
  }
};

function ChallengeFileFactory({
  challengeSettings,
}: {
  challengeSettings: unknown;
  log: GetChallengeArgsInput["log"];
}): ChallengeFileInput {
  return {
    getChallenge: (args) => getChallenge({ ...args, challengeSettings }),
    optionInputs,
    type,
    description,
  };
}

export default ChallengeFileFactory;
