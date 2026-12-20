const indexRoute   = require("./routes/index");
const users        = require("./routes/users");
const passwordReset = require("./routes/passwordReset");
const shops        = require("./routes/shops");
const products     = require("./routes/product");
const productAddon = require("./routes/productAddon");
const category     = require("./routes/category");
const bills        = require("./routes/billing");
const coupons      = require("./routes/coupon");
const dashboard    = require("./routes/dashboard");
const reports      = require("./routes/reports");
const dayClose     = require("./routes/dayClose");
const spend        = require("./routes/spend");

module.exports = function (app) {
    app.use("/", indexRoute);
    app.use("/api", users);
    app.use("/api", passwordReset);
    app.use("/api", shops);
    app.use("/api", products);
    app.use("/api", productAddon);
    app.use("/api", category);
    app.use("/api", bills);
    app.use("/api", coupons);
    app.use("/api", dashboard);
    app.use("/api", reports);
    app.use("/api", dayClose);
    app.use("/api", spend);
};
