// Wording on the customer sign page (MVP item 6). Written from scratch for OpenRepair Waivers.
// It names no law and never says a signature is legally valid. The consent text and the typed
// signature confirm line are hashed, and the hash goes into every sealed record, so a record shows
// exactly which wording the customer saw. A shop edited version arrives with the Settings screen.
//
// No parts supplier is named anywhere on these screens. test/supplier.test.js and
// test/signing.test.js check that.
'use strict';
const { hashOf } = require('./canonical');

const CONSENT = Object.freeze({
  version: 1,
  title: 'Before you sign',
  body: '{{shop.name}} is asking you to read and sign this document on a screen instead of on paper. If you agree, your typed name and drawn signature will be saved together with the date, the time and details of the device you sign on, as a record of what you agreed to. You will get a copy of the signed document. If you would rather sign on paper, tell a member of staff.',
  checkbox: 'I agree to sign this document electronically.',
  continue_button: 'Continue',
  paper_button: 'I would rather sign on paper.',
  declined: 'No problem. Please tell a member of staff that you would like a paper copy. Nothing has been signed.',
});

const SIGN = Object.freeze({
  top_line: 'Please read this document. Tick or initial each numbered point, then sign at the bottom.',
  clause_not_marked: 'Please tick this point before you sign. Ask a member of staff if anything is unclear.',
  initials_label: 'Your initials',
  typed_name_label: 'Type your full name',
  pad_label: 'Sign here with your finger or a pen',
  clear_button: 'Clear',
  typed_switch: 'Type my signature instead',
  drawn_switch: 'Draw my signature instead',
  typed_confirm: 'I agree that the name I typed in the box above is my signature.',
  sign_button: 'Sign and finish',
  above_button: 'By pressing Sign and finish, I confirm I have read this document and I am signing it.',
  empty_pad: 'Please draw your signature in the box.',
  done_title: 'Signed. Thank you.',
  done_body: 'Your verify code is shown below. Anyone with this code can check that this document has not been changed since you signed it.',
  done_kiosk: 'Please hand the tablet back to a member of staff. This screen clears in 20 seconds.',
  download_button: 'Download my copy',
  verify_link: 'Open the verify page for this document',
  copy_note: 'Your copy is a PDF file. Save it now: this link stops working when it expires. The verify code and record hash are printed in it.',
  copy_kiosk: 'Ask a member of staff if you would like a copy of the signed document.',
  expired: 'This signing link has expired or was already used. Please ask {{shop.name}} for a new one.',
  footer: 'Signing for {{shop.name}}. Ticket {{ticket.number}}.',
  footer_no_ticket: 'Signing for {{shop.name}}.',
  empty_value: 'none',
});

// The device condition section (phase 4, 2026-12-13): what staff wrote down about the device when
// it came in, shown to the customer above the document with one required tick. Plain facts only:
// no promise, no legal claim and no parts supplier.
const CONDITION = Object.freeze({
  version: 1,
  title: 'Your device as it came in',
  intro: 'A member of staff wrote down the condition of your device before any work started. Please check it. If anything is wrong, tell a member of staff before you sign.',
  power_label: 'Turns on',
  power: Object.freeze({ yes: 'Yes', no: 'No', not_tested: 'Not checked' }),
  damage_label: 'Visible damage',
  no_damage: 'None seen',
  areas: Object.freeze({
    screen: 'Screen', back: 'Back glass or cover', frame: 'Frame or edges', camera_lens: 'Camera lens',
    buttons: 'Buttons', charging_port: 'Charging port', speaker_mic: 'Speaker or microphone openings',
    liquid_indicator: 'Signs of liquid contact', other: 'Other',
  }),
  untested_label: 'Could not be checked before the repair',
  functions: Object.freeze({
    touch: 'Touch screen', display: 'Display', biometrics: 'Face or fingerprint unlock', cameras: 'Cameras',
    speakers: 'Speakers', microphone: 'Microphone', charging: 'Charging', wireless: 'Wi-Fi and Bluetooth',
    cellular: 'Calls and mobile data', buttons: 'Buttons', sensors: 'Sensors',
  }),
  none_listed: 'None listed',
  notes_label: 'Staff notes',
  photos_label: 'Photos taken when the device came in',
  photo_alt: 'Photo {{n}} of {{count}} of the device as it came in',
  ack: 'I have checked this description of my device as it came in.',
  ack_missing: 'Please tick the box under the description of your device before you sign.',
  changed: 'The description of your device was changed while you were signing. Please reload the page and check it again.',
});

// Other people signing the same document (phase 4, 2026-12-19): for example a parent or guardian,
// or the owner of a device someone else brings in. Staff add them when they start the signing; each
// one types their name, signs and ticks one box on the same screen, after the customer. Plain facts
// only: no promise, no legal claim and no parts supplier.
const COSIGN = Object.freeze({
  version: 1,
  title: 'Other people signing',
  intro: 'The shop asked the people below to sign this document too. Each person reads the document above, ticks their box, types their name and signs.',
  roles: Object.freeze({
    guardian: 'Parent or guardian', owner: 'Device owner', account_holder: 'Account holder', other: 'Other signer',
  }),
  heading: 'Signer {{n}}: {{role}}, {{name}}',
  confirm: 'I have read this document and I am signing it too.',
  name_label: 'Type your full name',
  confirm_missing: 'Signer {{n}}: please tick the box to say you have read this document.',
  name_missing: 'Signer {{n}}: please type your full name.',
  empty_pad: 'Signer {{n}}: please draw your signature in the box.',
  changed: 'The list of people signing was changed while you were signing. Please reload the page.',
});

// The parts of the wording that go into a record, each with its own hash.
const consentHash = () => hashOf({ version: CONSENT.version, title: CONSENT.title, body: CONSENT.body, checkbox: CONSENT.checkbox });
const typedConfirmHash = () => hashOf({ typed_confirm: SIGN.typed_confirm });

const conditionHash = () => hashOf(CONDITION);
const cosignHash = () => hashOf(COSIGN);

module.exports = { CONSENT, SIGN, CONDITION, COSIGN, consentHash, typedConfirmHash, conditionHash, cosignHash };
