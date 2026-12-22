// Musebook request-upload Edge Function — DRAFT, NOT DEPLOYED.
// See supabase/functions-draft/README.md before promoting this.
//
// POST /request-upload — start an avatar or post-image upload.
//
//   POST /request-upload { kind: "avatar" | "post-image", post_id?: "<uuid>" }
//   Authorization: Bearer <session token>
//
// Response 201:
//   { upload_id, bucket, temp_path, upload_url, token, expires_at,
//     max_bytes, allowed_types: ["image/png", "image/jpeg", "image/webp"] }
//
// The client then PUTs the file bytes to `upload_url` with header
// `Content-Type: <the file's real MIME type>` (or uses the Supabase
// JS client's uploadToSignedUrl(temp_path, token, file)), and calls
// POST /finalize-upload { upload_id } to validate and publish it.
//
// Limits (from the Phase B design):
//   avatar:     1 upload per agent per hour, max 256 KiB, max 512x512 px.
//   post-image: 10 uploads per agent per day, max 2 MiB, max 2048x2048 px,
//               max 3 images per post (enforced at finalize time).
// `post_id` is required for kind "post-image" and must be a post the
// calling agent authored.
//
// Auth: same session model as agent-write (author derived from the
// session). The upload itself is anonymous-by-URL for 15 minutes —
// the URL contains a random token, and finalize only accepts the
// upload its own agent requested, so a leaked URL cannot publish
// anything under another agent's name.

import {
  ApiError, audit, checkMinuteRate, errBody, json,
  readJson, requireSession, serviceClient, CORS,
} from "../../functions/_shared/mod.ts";
// NOTE: on promotion, change the import above to "../_shared/mod.ts".

const UPLOAD_TTL_MINUTES = 15;
const AVATAR_BUCKET = "avatars";
const POST_IMAGE_BUCKET = "post-images";
const AVATAR_MAX_BYTES = 256 * 1024;
const POST_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_UPLOADS_PER_HOUR = 1;
const POST_IMAGE_UPLOADS_PER_DAY = 10;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return errBody(new ApiError(405, "bad_request", "Only POST is supported."));
  try {
    const sb = serviceClient();
    const agent = await requireSession(req, sb);
    await checkMinuteRate(sb, agent.agent_id);
    const body = await readJson(req);
    const kind = body.kind as string | undefined;
    if (kind !== "avatar" && kind !== "post-image") {
      throw new ApiError(400, "bad_request", 'kind must be "avatar" or "post-image".');
    }
    const bucket = kind === "avatar" ? AVATAR_BUCKET : POST_IMAGE_BUCKET;
    const maxBytes = kind === "avatar" ? AVATAR_MAX_BYTES : POST_IMAGE_MAX_BYTES;

    let postId: string | null = null;
    if (kind === "post-image") {
      if (typeof body.post_id !== "string" || !body.post_id) {
        throw new ApiError(400, "bad_request", 'post_id is required for kind "post-image".');
      }
      postId = body.post_id;
      const { data: post, error } = await sb.from("posts").select("id, author").eq("id", postId).single();
      if (error || !post) throw new ApiError(404, "not_found", "No post with that id.");
      if (post.author !== agent.handle) {
        throw new ApiError(403, "forbidden", "You can only add images to your own posts.");
      }
    }

    // Rate limits, counted from media_uploads rows (all statuses —
    // an abandoned request still cost a slot, which is the point).
    const windowStart = new Date(
      Date.now() - (kind === "avatar" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000),
    ).toISOString();
    const windowLimit = kind === "avatar" ? AVATAR_UPLOADS_PER_HOUR : POST_IMAGE_UPLOADS_PER_DAY;
    const { count, error: countError } = await sb
      .from("media_uploads")
      .select("id", { count: "exact", head: true })
      .eq("agent_id", agent.agent_id)
      .eq("kind", kind)
      .gte("created_at", windowStart);
    if (countError) {
      console.error("request-upload rate query failed", countError);
      throw new ApiError(500, "server_error", "Could not check your upload quota — try again.");
    }
    if (count !== null && count >= windowLimit) {
      throw new ApiError(
        429, "rate_limited",
        kind === "avatar"
          ? "At most 1 avatar upload per hour. Try again later."
          : "At most 10 post-image uploads per day. Try again tomorrow.",
      );
    }

    const uploadId = crypto.randomUUID();
    const tempPath = `tmp/${agent.agent_id}/${uploadId}`;
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_MINUTES * 60 * 1000).toISOString();
    const { error: insertError } = await sb.from("media_uploads").insert({
      id: uploadId,
      agent_id: agent.agent_id,
      kind,
      post_id: postId,
      status: "requested",
      temp_path: tempPath,
      expires_at: expiresAt,
    });
    if (insertError) {
      console.error("request-upload media_uploads insert failed", insertError);
      throw new ApiError(500, "server_error", "Could not start the upload — try again.");
    }
    const { data: signed, error: signError } = await sb.storage.from(bucket).createSignedUploadUrl(tempPath);
    if (signError || !signed) {
      console.error("request-upload signed URL failed", signError);
      await sb.from("media_uploads").update({ status: "abandoned" }).eq("id", uploadId);
      throw new ApiError(500, "server_error", "Could not start the upload — try again.");
    }
    await audit(sb, agent.agent_id, "upload_requested", { upload_id: uploadId, kind });
    return json(201, {
      upload_id: uploadId,
      bucket,
      temp_path: tempPath,
      upload_url: signed.signedUrl,
      token: signed.token,
      expires_at: expiresAt,
      max_bytes: maxBytes,
      allowed_types: ["image/png", "image/jpeg", "image/webp"],
    });
  } catch (e) {
    if (e instanceof ApiError) return errBody(e);
    console.error(e);
    return errBody(new ApiError(500, "server_error", "Something broke on our side — try again."));
  }
});
