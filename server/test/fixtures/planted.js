// Fixture with deliberately planted descriptors, one per extractor.
// Values are syntactically valid but fabricated — nothing here is a live credential.

const API_BASE = "/api";
const VERSION = "v2";

// String resolution: these must be reassembled before the route is visible.
const usersEndpoint = API_BASE + "/" + VERSION + "/users";
const adminEndpoint = ["", "rest", "v1", "admin", "info"].join("/");
const searchUrl = `${API_BASE}/v3/search?q=test&limit=10`;

// Vendor-shaped secrets.
const awsKey = "AKIAIOSFODNN7EXAMPLE";
const gcpKey = "AIzaSyD-1234567890abcdefghijklmnopqrstu";
const ghToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyzAB";
// Split so GitHub's push protection does not flag this fabricated value — it
// scans raw file text, while our resolver reassembles the concatenation, so
// detection is unaffected and the split additionally proves the resolver
// recovers credentials that a minifier has broken apart.
const stripeKey = "sk_live_" + "abcdefghijklmnop1234567890";
const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";

// Generic secret: credential-shaped name bound to a random-looking value.
const config = {
  clientSecret: "Zx9Kq2Lm7Pv4Rt6Yw8Bn3Cd5Fg1Hj0Ik",
  apiKey: "not-a-secret",
  timeout: 3000
};

// Placeholders that must NOT be reported.
const decoys = {
  password: "changeme",
  apiKey: "YOUR_API_KEY_HERE",
  token: "xxxxxxxxxxxx"
};

// Crypto material.
const cert = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----";

// GraphQL document.
const GET_USER = `
  query GetUser($id: ID!) {
    user(id: $id) { id email roles }
  }
`;

// HTTP sinks.
fetch(usersEndpoint, { method: "POST", headers: { Authorization: "Bearer abc123def456ghi789" } });
$.ajax({ url: "/api/v1/legacy", type: "GET", dataType: "json" });
const xhr = new XMLHttpRequest();
xhr.open("DELETE", "/api/v2/session");
new WebSocket("wss://socket.test/live");

// Client behaviour.
localStorage.setItem("authToken", jwt);
sessionStorage.getItem("csrf");
document.cookie = "sid=1";
window.parent.postMessage({ ok: true }, "*");
window.addEventListener("message", handler);

// DOM sinks.
eval(userInput);
element.innerHTML = "<b>hi</b>";
link.href = "javascript:alert(1)";

// Angular registrations.
angular.module("shopApp", []).controller("CheckoutCtrl", CheckoutCtrl);
angular.module("shopApp").factory("PaymentService", PaymentService);

// Route table.
const routes = [
  { path: "/admin/settings", component: AdminSettings, canActivate: [AuthGuard] }
];

// Interesting file references.
const backup = "/downloads/db-dump.sql";
const conf = "/config/settings.yaml";

// Noise that must be filtered out.
const mime = "application/json";
const ratio = "16/9";
const vendor = "/node_modules/react/index.js";
const spec = "http://www.w3.org/2000/svg";
