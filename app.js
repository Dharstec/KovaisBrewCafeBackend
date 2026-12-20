/* Builds the Express app without starting a server, so tests can use it. */
const express = require("express");
const cors    = require("cors");
const helmet  = require("helmet");
require("dotenv").config();

const { notFound, errorHandler } = require("./helpers/http");

/* CORS_ORIGINS: comma-separated list of allowed web origins, e.g.
   https://pos.example.com,http://localhost:4200. Unset = allow any origin
   (the API is protected by tokens, not cookies). */
function corsOptions() {
    const list = (process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length) return {};
    return {
        origin(origin, cb) {
            if (!origin || list.includes(origin)) return cb(null, true);
            cb(null, false);
        }
    };
}

function createApp() {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);

    app.use(helmet());
    app.use(cors(corsOptions()));
    app.use(express.json({ limit: '1mb' }));
    app.use(express.urlencoded({ limit: '1mb', extended: true }));

    require("./baseroute")(app);

    app.use(notFound);
    app.use(errorHandler);
    return app;
}

module.exports = { createApp };
