#!/usr/bin/env node
// Make the web-sized copy of the photo: photo.jpg (a ~1.2 MB, 912 px wide PNG)
// scaled down and saved as a JPEG of a few tens of KB.
//
// The web pages show the photo at 150–250 CSS px, so the full-size file is a
// megabyte of download nobody can see. The PDFs keep using the original.
//
// Output: photo.web.<hash>.jpg, where <hash> is the first 16 hex digits of
// photo.jpg's SHA-256. scripts/embed.mjs only picks the file up when that hash
// matches the current photo.jpg, so a replaced photo can never be shown next
// to a stale small copy — the pages fall back to the full-size image until this
// script is run again:
//
//   npm run photo        (needs Playwright's Chromium: npx playwright install chromium)
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chromium } from "@playwright/test";

const WIDTH = 480; // ~2x the largest size any theme displays it at
const QUALITY = 0.86;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(root, "photo.jpg"));
const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
const isPng = source.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
const sourceUri = `data:image/${isPng ? "png" : "jpeg"};base64,${source.toString("base64")}`;

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const jpegBase64 = await page.evaluate(
    async ({ uri, width, quality }) => {
      const img = new Image();
      img.src = uri;
      await img.decode();
      const scale = Math.min(1, width / img.naturalWidth);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", quality).split(",")[1];
    },
    { uri: sourceUri, width: WIDTH, quality: QUALITY },
  );
  for (const f of readdirSync(root)) {
    if (f.startsWith("photo.web.") && f.endsWith(".jpg")) rmSync(join(root, f));
  }
  const out = `photo.web.${hash}.jpg`;
  const bytes = Buffer.from(jpegBase64, "base64");
  writeFileSync(join(root, out), bytes);
  console.log(`Wrote ${out} (${(bytes.length / 1024).toFixed(1)} KB, from ${(source.length / 1024).toFixed(0)} KB)`);
} finally {
  await browser.close();
}
