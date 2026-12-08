#!/usr/bin/env node
// Dev-only mock of a Shelly Gen2+ relay driving a step-by-step (FAAC E1-style) gate,
// with a BTHome door sensor that reads open whenever the gate is not fully closed.
//
//   PORT=8080 TRAVEL_TIME=20 node scripts/mock-shelly.js
//
//   GET /rpc/Switch.Set?id=0&on=true          -> one pulse
//   GET /rpc/BTHomeSensor.GetStatus?id=201    -> {"id":201,"value":true|false}

const http = require("http");

const PORT = Number(process.env.PORT) || 8080;
const TRAVEL_TIME = Number(process.env.TRAVEL_TIME) || 20;
const TICK_MS = 100;

// What one pulse does in each state (E1 logic)
const PULSE = {
    closed: "opening",
    open: "closing",
    opening: "stopped",
    closing: "opening",
    stopped: "closing",
};

let state = "closed";
let position = 0; // 0 = fully closed, 1 = fully open

function setState(next) {
    console.log(`[gate] ${state} -> ${next} (position ${Math.round(position * 100)}%)`);
    state = next;
}

setInterval(() => {
    const step = TICK_MS / (TRAVEL_TIME * 1000);
    if (state === "opening") {
        position = Math.min(1, position + step);
        if (position === 1) setState("open");
    } else if (state === "closing") {
        position = Math.max(0, position - step);
        if (position === 0) setState("closed");
    }
}, TICK_MS);

function send(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
}

http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const params = url.searchParams;

    if (url.pathname === "/rpc/Switch.Set" && params.get("id") === "0") {
        if (params.get("on") === "true") {
            console.log("[relay] pulse");
            setState(PULSE[state]);
        }
        return send(res, 200, { was_on: false });
    }

    if (url.pathname === "/rpc/BTHomeSensor.GetStatus" && params.get("id") === "201") {
        return send(res, 200, { id: 201, value: position > 0 });
    }

    send(res, 404, { code: 404, message: `No handler for ${url.pathname}` });
}).listen(PORT, "127.0.0.1", () => {
    console.log(`Mock Shelly on http://127.0.0.1:${PORT} (travel time ${TRAVEL_TIME}s, gate closed)`);
});
