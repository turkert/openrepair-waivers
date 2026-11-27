// One place for the current time, so tests can move the clock forward instead of waiting.
// The app never changes the offset itself; only test code in the same process does.
let offset = 0;
const now = () => Date.now() + offset;
function advanceForTests(ms) { offset += ms; }
function resetForTests() { offset = 0; }

module.exports = { now, advanceForTests, resetForTests };
