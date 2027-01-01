/**
 * /device — approve a terminal login (SPEC-CLOUD.md "Terminal device login").
 *
 * load: no session → /login?next=<this URL>. Without `?code=` the page asks for
 * the code; with one it shows who is asking (name, IP, time), or why the code
 * can't be approved. Opening a link never approves anything.
 *
 * actions (same-origin form POSTs; hooks.server.ts refuses cross-site ones,
 * and the session is checked again here): approve and deny the `code` field,
 * for the `account` the page named. Another tab may have signed in to a
 * different one since, and a person approves what the screen said.
 */
import { fail, redirect } from "@sveltejs/kit";
import { HttpError, requirePlatform } from "#lib/server/api-util.ts";
import { resolveSecret } from "#lib/server/auth.ts";
import { decideDeviceLogin, findPendingDeviceLogin, normalizeUserCode } from "#lib/server/device-login.ts";
import type { Actions, PageServerLoad, RequestEvent } from "./$types";

const BAD_CODE = "That doesn't look like a code. It is eight letters, like BCDF-GHJK.";

export const load: PageServerLoad = async (event) => {
  const { locals, url } = event;
  if (!locals.user) redirect(303, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
  const userEmail = locals.user.email;
  const typed = url.searchParams.get("code")?.trim() ?? "";
  const ask = (error: string | null) => ({ status: "enter" as const, userEmail, typed, error });
  // An action's own result is what the page shows; don't look the code up again.
  if (!typed || event.request.method !== "GET") return ask(null);
  const userCode = normalizeUserCode(typed);
  if (!userCode) return ask(BAD_CODE);
  const { env } = requirePlatform(event);
  try {
    const request = await findPendingDeviceLogin(env.DB, {
      userId: locals.user.id,
      userCode,
      secret: resolveSecret(env),
      now: new Date(),
    });
    return { status: "review" as const, userId: locals.user.id, userEmail, userCode, request };
  } catch (err) {
    if (err instanceof HttpError) return ask(err.message);
    throw err;
  }
};

async function decide(event: RequestEvent, approve: boolean) {
  const user = event.locals.user;
  if (!user) return fail(401, { error: "Your session ended. Sign in again and retry." });
  const form = await event.request.formData();
  const userCode = normalizeUserCode(String(form.get("code") ?? ""));
  if (!userCode) return fail(400, { error: BAD_CODE });
  if (form.get("account") !== user.id) {
    return fail(409, { error: `You are now signed in as ${user.email}. Enter the code again to review it for this account.` });
  }
  const { env } = requirePlatform(event);
  try {
    const clientName = await decideDeviceLogin(env.DB, {
      userId: user.id,
      userCode,
      secret: resolveSecret(env),
      approve,
      now: new Date(),
    });
    return { decided: approve ? ("approved" as const) : ("denied" as const), clientName };
  } catch (err) {
    if (err instanceof HttpError) return fail(err.status, { error: err.message });
    throw err;
  }
}

export const actions: Actions = {
  approve: (event) => decide(event, true),
  deny: (event) => decide(event, false),
};
