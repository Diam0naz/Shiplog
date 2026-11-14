import { NextResponse } from "next/server";
import { postToFarcaster } from "@/lib/farcaster";
import { postToLinkedIn } from "@/lib/linkedin";
import {
  ExpiredError,
  isPlatform,
  NotConnectedError,
  PLATFORM_LABELS,
  PLATFORMS,
  type Platform,
} from "@/lib/publish";
import { requireUser } from "@/lib/session";
import { recordShip } from "@/lib/streak";
import { recordShipDb } from "@/lib/builders";
import { dbConfigured } from "@/lib/db";
import { postToX } from "@/lib/x";
import { parseImages, type PostImage } from "@/lib/images";

// PUBLISHERS type: add the third argument
const PUBLISHERS: Record<
  Platform,
  (
    userId: string,
    text: string,
    images: PostImage[],
  ) => Promise<{ id?: string; url?: string }>
> = { linkedin: postToLinkedIn, x: postToX, farcaster: postToFarcaster };
// (postToX can keep its two-argument signature for now; X posts text only.)

type Result = {
  platform: Platform;
  ok: boolean;
  id?: string;
  url?: string;
  error?: string;
  /** A missing or expired credential, as opposed to a rejected publish. */
  connection?: boolean;
};

const usage = (origin: string) =>
  `Connect an account first: LinkedIn at ${origin}/api/linkedin/connect, X at ${origin}/api/x/connect, or Farcaster at ${origin}/api/farcaster/connect`;

export async function POST(req: Request) {
  const user = await requireUser(req);
  if (!user)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = await req.json();
  const { text, texts, targets } = body as {
    text?: unknown;
    texts?: unknown;
    targets?: unknown;
  };

  // `text` is the shared default, used for any platform without its own copy.
  // It is optional now that posts can be fully per-platform, but when present it
  // must be a string.
  if (text !== undefined && typeof text !== "string") {
    return NextResponse.json({ error: "invalid text" }, { status: 400 });
  }
  const base = typeof text === "string" ? text : undefined;

  // Per-platform overrides: { linkedin?, x?, farcaster? }, each a string. This
  // is what lets LinkedIn carry a detailed writeup while X stays tight.
  const perPlatform: Partial<Record<Platform, string>> = {};
  if (texts !== undefined && texts !== null) {
    if (typeof texts !== "object" || Array.isArray(texts)) {
      return NextResponse.json({ error: "invalid texts" }, { status: 400 });
    }
    for (const [k, v] of Object.entries(texts as Record<string, unknown>)) {
      if (!isPlatform(k)) continue;
      if (typeof v !== "string") {
        return NextResponse.json(
          { error: `invalid text for ${k}` },
          { status: 400 },
        );
      }
      perPlatform[k] = v;
    }
  }

  // The text a given platform publishes: its own override, else the shared one.
  const contentFor = (p: Platform) =>
    (perPlatform[p]?.trim() || base?.trim() || "");

  const images = parseImages(
    (body as { images?: unknown }).images,
    new URL(req.url).origin,
  );
  if (images === null) {
    return NextResponse.json({ error: "invalid images" }, { status: 400 });
  }

  // With no explicit list, publish everywhere that is connected — the old
  // single-platform behaviour, generalised.
  const explicit = Array.isArray(targets) && targets.length > 0;
  if (explicit && !(targets as unknown[]).every(isPlatform)) {
    return NextResponse.json(
      { error: `unknown target; expected ${PLATFORMS.join(", ")}` },
      { status: 400 },
    );
  }
  const chosen: Platform[] = explicit
    ? ([...new Set(targets as Platform[])] as Platform[])
    : PLATFORMS;

  // Every chosen platform needs some text — its own override or the shared
  // default. An implicit "post everywhere" that reaches an unconnected platform
  // is still fine: it's skipped in the loop below.
  const missing = chosen.filter((p) => !contentFor(p));
  if (missing.length > 0) {
    return NextResponse.json(
      {
        error: `no text to post for ${missing
          .map((p) => PLATFORM_LABELS[p])
          .join(", ")}`,
      },
      { status: 400 },
    );
  }

  // X threads anything over 280 characters (see lib/x.ts) and Farcaster threads
  // over 320 bytes, so only a runaway draft is rejected — a sanity cap, not the
  // per-post limit.
  const runaway = chosen.find((p) => contentFor(p).length > 10_000);
  if (runaway) {
    return NextResponse.json(
      { error: `${PLATFORM_LABELS[runaway]} post is over 10,000 characters` },
      { status: 400 },
    );
  }

  const origin = new URL(req.url).origin;
  const results: Result[] = [];

  for (const platform of chosen) {
    try {
      const out = await PUBLISHERS[platform](user.id, contentFor(platform), images);
      results.push({ platform, ok: true, id: out.id, url: out.url });
    } catch (e) {
      const message = e instanceof Error ? e.message : "post failed";
      // On an implicit "post everywhere" request, a platform that was never
      // connected is simply not a target.
      if (!explicit && e instanceof NotConnectedError) continue;
      const connection =
        e instanceof NotConnectedError || e instanceof ExpiredError;
      results.push({ platform, ok: false, error: message, connection });
      // Surface storage misconfiguration (missing Blob store, bad key) as a
      // server error rather than a connection problem.
      if (!(e instanceof NotConnectedError) && !(e instanceof ExpiredError))
        console.error(`${PLATFORM_LABELS[platform]} publish failed`, e);
    }
  }

  if (results.length === 0) {
    return NextResponse.json({ error: usage(origin) }, { status: 409 });
  }

  // A shipped post counts toward the streak. Best-effort: never fail a
  // successful publish because the streak log couldn't be written.
  if (results.some((r) => r.ok)) {
    const okPlatforms = results.filter((r) => r.ok).map((r) => r.platform);
    try {
      await recordShip(user.id);
      // Mirror into Postgres for pod cadence, when a builder DB is configured.
      if (dbConfigured()) await recordShipDb(user.id, okPlatforms);
    } catch (e) {
      console.error("recordShip failed", e);
    }
  }

  const failed = results.filter((r) => !r.ok);
  const ok = failed.length === 0;
  const status = ok
    ? 200
    : failed.every((r) => r.connection)
      ? 409
      : failed.length === results.length
        ? 502
        : 207;

  return NextResponse.json(
    {
      ok,
      results,
      ...(ok
        ? {}
        : {
            error: failed
              .map((r) => `${PLATFORM_LABELS[r.platform]}: ${r.error}`)
              .join("; "),
          }),
    },
    { status },
  );
}
