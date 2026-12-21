# Sign page languages

The customer sign page speaks the language of the template being signed. Set the language in the template editor (Language of this template) and write the template text in that language. Everything the customer reads that the shop did not write follows it: the consent step, the instructions and buttons, the error messages for missing ticks and signatures, the device condition section, the other signers section, the thank you screen and the expired link message. The html `lang` attribute is set too, so screen readers read the page in the right language.

## Languages today

| Code | Language |
| --- | --- |
| en | English |
| es | Español |
| fr | Français |
| de | Deutsch |
| pt | Português (written for Brazil) |

A template code with a region uses its first part, so `pt-BR` and `pt-PT` get Portuguese and `fr-CA` gets French. A template in any other language, for example `tr`, gets the English sign page until its wording is added. The PDF copy can now draw Latin letters with every accent, Greek and Cyrillic (see `docs/PDF.md`), so a Turkish, Polish or Russian template prints correctly in the copy even while its sign page is in English. More sign page languages are something we're working on.

## The translated wording is a starting point

The wording in `src/sign-languages.js` was written for this project. Like the English text, it names no law and does not say a signature is legally valid anywhere. Have someone who speaks the language well read it before you use it with customers. To change it, change the file and deploy your copy; a change to the consent text, the typed signature line, the device condition wording or the other signers wording changes its hash.

## What goes into a record

A record signed on a sign page in a language other than English holds `language` (for example `es`). The consent text, the tick box wording, the typed signature confirm line, the button label, the device condition labels and the other signers wording in the record are the ones the customer saw, each with the hash of that language's wording. Records signed in English keep their exact shape and the same wording hashes as before languages came.

The server checks the button label and the typed signature confirm line against the signing's language, so a page left open from another language cannot finish a signing.

## PDF copy

The signed copy prints the customer's wording as stored in the record, and the device condition section in the record's language. The details section names the sign page language. The other labels of the PDF copy and the audit report are in English for now; we're working on it.

## For contributors

- Every language in `src/sign-languages.js` must have exactly the keys of the English wording in `src/sign-wording.js`, the same version numbers and the same `{{placeholders}}`. `test/languages.test.js` checks this, that every letter can be drawn in the PDF, and that the text has no dashes, markup, supplier names or legal claims.
- `public/app.js` keeps `SIGN_LANGUAGES` equal to `LANGUAGES` in `src/sign-wording.js`; the same test checks it.
- `public/sign.js` takes every customer text from the wording it is sent, with the English text only as a fallback before the page has loaded.
