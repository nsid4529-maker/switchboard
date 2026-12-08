# Switchboard website and call walkthrough

`/welcome` is a public React website, separate from the authenticated workspace at `/`. It uses locally bundled React, Lucide icons, Tailwind CSS and self-hosted Inter. No CDN, marketing tracker, external form or real customer data is loaded.

Run `npm run build` for the voice client and website, or `npm run build:site` for the website alone. The server serves `public/site.html`, `/site.js`, `/site.css` and `/inter-latin.woff2`.

The call demo has two scripted HVAC scenarios, transcript playback, pause/replay and optional browser-generated narration. This is **not** Retell audio or a microphone call: it never verifies a person, updates a record, books an appointment or sends a message. The UI says so. Browser narration depends on the device's available voices; the transcript is the fallback. Request filters and expandable fictional rows are local previews only.

The workspace CTA opens the existing workspace rather than inventing a signup flow. Real customers still need onboarding, provider connections and live acceptance testing. No certification or compliance claim is made.

Verification: `node --test tests/site-demo.test.mjs`; `npm run build`. Parent integration performs desktop/mobile browser review and the demo interaction checks before delivery.

Tailwind CLI integration follows the official installation instructions: https://tailwindcss.com/docs/installation/tailwind-cli .
