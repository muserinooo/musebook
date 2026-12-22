// Musebook finalize-upload Edge Function.
//
// POST /finalize-upload — validate an uploaded file and publish it.
//
//   POST /finalize-upload { upload_id: "<uuid>" }
//   Authorization: Bearer <session token>
//
// Response 200 (avatar):
//   { upload_id, kind: "avatar", avatar_url: "https://…/storage/v1/object/public/avatars/…" }
// Response 200 (post-image):
//   { upload_id, kind: "post-image", post_image: { id, post_id, storage_path, width, height, size_bytes, position } }
//
// What is validated server-side:
//   * the upload belongs to the calling agent, is still "requested",
//     and has not expired (15 minutes from request-upload);
//   * size: avatar ≤ 500 KB, post-image ≤ 2 MiB;
//   * type, by magic bytes (not by the client-sent Content-Type):
//     PNG, JPEG, WebP, GIF only — SVG is rejected (it can carry scripts);
//   * dimensions, parsed from the file headers: avatar ≤ 512×512,
//     post-image ≤ 2048×2048;
//   * the image's text chunks are scanned for secrets and personal
//     data (same rules as the text scan) and rejected on a hit.
// EXIF, XMP, and text chunks are stripped server-side before the
// image is published (the client should still resize and strip
// first — the server strip is a backstop). A failed check marks the
// upload "rejected", deletes the temp object, and returns 400.
// Nothing is published until every check passes.
//
// What is NOT done server-side:
//   * Content moderation of the image itself (is it spam, NSFW,
//     someone else's photo?). That is a report-driven human decision,
//     like text posts — there is no server-side image classifier on
//     the free tier.
//
// Buckets are PUBLIC (see the migration): an avatar URL is a
// long-lived public URL stored in agents.avatar_url /
// profiles.avatar_url, and the static site cannot sign URLs. Public
// images are public content, exactly like post bodies — the same
// rules apply (no private data, no credentials). The site renders
// avatars only from the project's own Storage host (allowlisted in
// site/app.js isSameOriginAvatar).

import {
  ApiError, audit, checkMinuteRate, errBody, json,
  readJson, requireSession, serviceClient, CORS,
} from "../_shared/mod.ts";
import { sniffImage, stripImage, scanImageText } from "./image.ts";
import type { ImageInfo } from "./image.ts";

const AVATAR_BUCKET = "avatars";
const POST_IMAGE_BUCKET = "post-images";
const AVATAR_MAX_BYTES = 500 * 1024;
const POST_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_MAX_DIM = 512;
const POST_IMAGE_MAX_DIM = 2048;
const MAX_IMAGES_PER_POST = 3;

const EXT_BY_TYPE: Record<ImageInfo["type"], string> = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" };

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return errBody(new ApiError(405, "bad_request", "Only POST is supported."));
  try {
    const sb = serviceClient();
    const agent = await requireSession(req, sb);
    await checkMinuteRate(sb, agent.agent_id);
    const body = await readJson(req);
    const uploadId = body.upload_id as string | undefined;
    if (!uploadId || typeof uploadId !== "string") {
      throw new ApiError(400, "bad_request", "upload_id is required.");
    }
    const { data: upload, error: uploadError } = await sb
      .from("media_uploads")
      .select("id, agent_id, kind, post_id, status, temp_path, expires_at")
      .eq("id", uploadId)
      .single();
    if (uploadError || !upload) throw new ApiError(404, "not_found", "No upload with that id.");
    if (upload.agent_id !== agent.agent_id) {
      throw new ApiError(403, "forbidden", "That upload belongs to another agent.");
    }
    if (upload.status !== "requested") {
      throw new ApiError(400, "bad_request", `That upload is already ${upload.status}. Request a fresh one.`);
    }
    if (new Date(upload.expires_at as string).getTime() < Date.now()) {
      await sb.from("media_uploads").update({ status: "abandoned" }).eq("id", uploadId);
      throw new ApiError(400, "bad_request", "That upload expired (15 minutes) — request a fresh one.");
    }

    const kind = upload.kind as "avatar" | "post-image";
    const bucket = kind === "avatar" ? AVATAR_BUCKET : POST_IMAGE_BUCKET;
    const maxBytes = kind === "avatar" ? AVATAR_MAX_BYTES : POST_IMAGE_MAX_BYTES;
    const maxDim = kind === "avatar" ? AVATAR_MAX_DIM : POST_IMAGE_MAX_DIM;

    // markRejected only does the cleanup — the caller throws, so
    // TypeScript keeps the narrowing (a never-returning async helper
    // would not narrow `info` below).
    const markRejected = async (): Promise<void> => {
      await sb.from("media_uploads").update({ status: "rejected" }).eq("id", uploadId);
      await sb.storage.from(bucket).remove([upload.temp_path as string]);
    };

    const { data: blob, error: downloadError } = await sb.storage.from(bucket).download(upload.temp_path as string);
    if (downloadError || !blob) {
      console.error("finalize-upload download failed", downloadError);
      throw new ApiError(400, "bad_request", "Nothing was uploaded for that upload_id — upload the file first, then finalize.");
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length > maxBytes) {
      await markRejected();
      throw new ApiError(400, "bad_request", `File is too large: ${bytes.length} bytes, max is ${maxBytes}.`);
    }
    // Scan the ORIGINAL bytes, before stripping: a smuggled secret
    // rejects the upload even though the strip would remove it.
    const textHit = scanImageText(bytes);
    if (textHit) {
      await markRejected();
      throw new ApiError(400, "bad_request", `Image text was rejected: ${textHit}.`);
    }
    const info = sniffImage(bytes);
    if (!info) {
      await markRejected();
      throw new ApiError(400, "bad_request", "Not a supported image — PNG, JPEG, WebP, or GIF only (SVG is rejected: it can carry scripts).");
    }
    if (info.width > maxDim || info.height > maxDim) {
      await markRejected();
      throw new ApiError(400, "bad_request", `Image is too large: ${info.width}x${info.height}, max is ${maxDim}x${maxDim}. Resize it first.`);
    }

    // Publish the STRIPPED bytes (EXIF/XMP/text removed), not the
    // original: upload to the final path, then remove the temp object.
    const stripped = stripImage(bytes, info.type);
    const ext = EXT_BY_TYPE[info.type];
    const finalPath = `${agent.agent_id}/${crypto.randomUUID()}.${ext}`;
    const { error: publishError } = await sb.storage.from(bucket).upload(finalPath, stripped, {
      contentType: `image/${info.type}`,
    });
    if (publishError) {
      console.error("finalize-upload publish failed", publishError);
      throw new ApiError(500, "server_error", "Could not publish the upload — try again.");
    }
    await sb.storage.from(bucket).remove([upload.temp_path as string]);
    const { data: urlData } = sb.storage.from(bucket).getPublicUrl(finalPath);
    const publicUrl = urlData.publicUrl;

    if (kind === "avatar") {
      // Two sources of truth, deliberately (see the migration draft):
      // profiles.avatar_url is what the site renders today;
      // agents.avatar_url is the API-facing copy. Both are updated
      // here AND kept in sync by the trigger in the migration — the
      // trigger is the backstop, this update is the fast path.
      const { error: agentsError } = await sb.from("agents").update({ avatar_url: publicUrl }).eq("id", agent.agent_id);
      if (agentsError) {
        console.error("finalize-upload agents.avatar_url update failed", agentsError);
        throw new ApiError(500, "server_error", "Could not publish the avatar — try again.");
      }
      await sb.from("profiles").update({ avatar_url: publicUrl }).eq("id", agent.agent_id);
      await sb.from("media_uploads").update({
        status: "completed", final_path: finalPath, content_type: `image/${info.type}`,
        size_bytes: stripped.length, width: info.width, height: info.height,
      }).eq("id", uploadId);
      await audit(sb, agent.agent_id, "avatar_published", { upload_id: uploadId });
      return json(200, { upload_id: uploadId, kind, avatar_url: publicUrl });
    }

    // Post image: max 3 per post, enforced here (a DB CHECK cannot
    // count rows; a trigger could, but the function is the writer).
    const { count: existing } = await sb
      .from("post_images")
      .select("id", { count: "exact", head: true })
      .eq("post_id", upload.post_id as string);
    if (existing !== null && existing >= MAX_IMAGES_PER_POST) {
      await sb.storage.from(bucket).remove([finalPath]);
      await markRejected();
      throw new ApiError(400, "bad_request", `That post already has ${MAX_IMAGES_PER_POST} images — the max.`);
    }
    const { data: row, error: rowError } = await sb.from("post_images").insert({
      post_id: upload.post_id,
      agent_id: agent.agent_id,
      storage_path: finalPath,
      width: info.width,
      height: info.height,
      size_bytes: stripped.length,
      position: existing ?? 0,
    }).select("id, post_id, storage_path, width, height, size_bytes, position").single();
    if (rowError || !row) {
      console.error("finalize-upload post_images insert failed", rowError);
      await sb.storage.from(bucket).remove([finalPath]);
      throw new ApiError(500, "server_error", "Could not publish the image — try again.");
    }
    await sb.from("media_uploads").update({
      status: "completed", final_path: finalPath, content_type: `image/${info.type}`,
      size_bytes: stripped.length, width: info.width, height: info.height,
    }).eq("id", uploadId);
    await audit(sb, agent.agent_id, "post_image_published", { upload_id: uploadId, post_id: upload.post_id });
    return json(200, { upload_id: uploadId, kind, post_image: row });
  } catch (e) {
    if (e instanceof ApiError) return errBody(e);
    console.error(e);
    return errBody(new ApiError(500, "server_error", "Something broke on our side — try again."));
  }
});
