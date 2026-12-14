# Polar.sh and release setup

Follow these steps once, before publishing, so Pro activation reaches your live Polar.sh organization. Until you do, Pro fails closed: Activate reports that the organization is not configured and makes no network request, and Open checkout shows a notice.

## 1. Create the product

1. In the Polar.sh dashboard create a one-time product named `AttachmentGuard Pro` priced at `$19 USD`.
2. Add a **License Keys** benefit (suggested prefix `AGPRO`, no expiry, no activation limit).
3. Copy your **Organization ID** (a UUID) from the organization settings page.
4. Create a **Checkout Link** for the product and copy its HTTPS URL.

## 2. Set the two constants

Open `src/polar-license.js` and replace the placeholder values:

| Constant | Replace this value | With |
| --- | --- | --- |
| `POLAR_ORG_ID` | `REPLACE_WITH_POLAR_ORG_ID` | your Organization ID UUID |
| `POLAR_CHECKOUT_URL` | `REPLACE_WITH_POLAR_CHECKOUT_URL` | your Checkout Link URL (`https://...`) |

The values are compiled in on purpose, so users cannot point the plugin at a different seller.

## 3. Rebuild and verify

```sh
npm run build
npm test
shasum -a 256 main.js   # run the build three times; the three digests must match
```

Before tagging, search the built `main.js` for `REPLACE_WITH`; it must return nothing.

## 4. Publish

1. Tag the release `1.0.0` and attach `main.js`, `manifest.json` and `styles.css`.
2. Submit the repository to the community plugin directory and wait for the automated review.
3. Declare Pro as an optional payment, matching the README disclosure.
