var Service, Characteristic;
const packageJson = require("./package.json");
const http = require("http");
const https = require("https");
const { JSONPath } = require("jsonpath-plus");

module.exports = function (homebridge) {
    Service = homebridge.hap.Service;
    Characteristic = homebridge.hap.Characteristic;
    homebridge.registerAccessory(
        "homebridge-garage-door-shelly1",
        "GarageDoorOpener",
        GarageDoorOpener
    );
};

function GarageDoorOpener(log, config) {
    this.log = log;
    this.config = config;

    this.name = config.name;

    this.openURL = config.openURL;
    this.closeURL = config.closeURL;

    this.openTime = config.openTime || 10;
    this.closeTime = config.closeTime || 10;

    this.switchOff = config.switchOff || false;
    this.switchOffDelay = config.switchOffDelay || 2;

    this.autoLock = config.autoLock || false;
    this.autoLockDelay = config.autoLockDelay || 20;

    this.stopDetection = config.stopDetection || false;
    this.lastOpenCommand = 0;
    this.isStopped = false;

    this.manufacturer = config.manufacturer || packageJson.author.name;
    this.serial = config.serial || packageJson.version;
    this.model = config.model || packageJson.name;
    this.firmware = config.firmware || packageJson.version;

    this.username = config.username || null;
    this.password = config.password || null;
    this.timeout = config.timeout || 3000;

    this.http_method = config.http_method || "GET";

    this.polling = config.polling || false;
    this.pollInterval = config.pollInterval || 120;
    this.movementPollInterval = config.movementPollInterval || 2;
    this.isMoving = false;

    this.statusURL = config.statusURL;
    this.statusKey = config.statusKey || "$.inputs[0].input";

    this.statusValueOpen = config.statusValueOpen || "0";
    this.statusValueClosed = config.statusValueClosed || "1";
    this.statusValueOpening = config.statusValueOpening || "2";
    this.statusValueClosing = config.statusValueClosing || "3";

    if (this.username != null && this.password != null) {
        this.auth = {
            user: this.username,
            pass: this.password,
        };
    }

    this.service = new Service.GarageDoorOpener(this.name);
}

GarageDoorOpener.prototype = {
    identify: function (callback) {
        this.log("Identify requested!");
        callback();
    },

    _httpRequest: function (url, body, method, callback) {
        const client = url.startsWith("https:") ? https : http;
        const req = client.request(url, {
            method: this.http_method,
            timeout: this.timeout,
            rejectUnauthorized: false,
            auth: this.auth ? this.auth.user + ":" + this.auth.pass : undefined,
        }, (response) => {
            let responseBody = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => {
                responseBody += chunk;
            });
            response.on("end", () => {
                callback(null, response, responseBody);
            });
        });
        req.on("timeout", () => {
            req.destroy(new Error("Request to " + url + " timed out after " + this.timeout + " ms"));
        });
        req.on("error", (error) => {
            callback(error);
        });
        req.end(body);
    },

    _fetchStatus: function (callback) {
        var url = this.statusURL;

        if (this.config.debug) {
            this.log.debug("Getting status: %s", url);
        }

        this._httpRequest(
            url,
            "",
            "GET",
            function (error, response, responseBody) {
                if (error) {
                    callback(error);
                } else {
                    let statusValue = 0;

                    if (this.statusKey) {
                        var originalStatusValue = JSONPath({
                            path: this.statusKey,
                            json: typeof responseBody === "string" ?
                                JSON.parse(responseBody) :
                                responseBody,
                        })[0];

                        if (new RegExp(this.statusValueOpen).test(originalStatusValue)) {
                            statusValue = 0;
                        } else if (
                            new RegExp(this.statusValueClosed).test(originalStatusValue)
                        ) {
                            statusValue = 1;
                        } else if (
                            new RegExp(this.statusValueOpening).test(originalStatusValue)
                        ) {
                            statusValue = 2;
                        } else if (
                            new RegExp(this.statusValueClosing).test(originalStatusValue)
                        ) {
                            statusValue = 3;
                        }

                        if (this.config.debug) {
                            this.log.debug(
                                "Transformed status value from %s to %s (%s)",
                                originalStatusValue,
                                statusValue,
                                this.statusKey
                            );
                        }
                    } else {
                        statusValue = responseBody;
                    }
                    callback(null, statusValue);
                }
            }.bind(this)
        );
    },

    _getStatus: function (callback) {
        this._fetchStatus(function (error, statusValue) {
            if (error) {
                this.log.error("Error getting status: %s", error.message);
                this.service
                    .getCharacteristic(Characteristic.CurrentDoorState)
                    .updateValue(new Error("Polling failed"));
                callback(error);
            } else {
                // A stopped gate reads as open, so keep Stopped until the sensor reports something else
                if (statusValue !== 0) {
                    this.isStopped = false;
                }
                this.service
                    .getCharacteristic(Characteristic.CurrentDoorState)
                    .updateValue(this.isStopped ? 4 : statusValue);
                this.service
                    .getCharacteristic(Characteristic.TargetDoorState)
                    .updateValue(statusValue);

                if (this.config.debug) {
                    this.log.debug("Updated door state to: %s", statusValue);
                }

                callback();
            }
        }.bind(this));
    },

    setTargetDoorState: function (value, callback) {
        var url;

        this.log.debug("Setting targetDoorState to %s", value);

        // Step-by-step boards stop, rather than close, when pulsed while still opening
        const isStop = this.stopDetection && value === 1 &&
            Date.now() - this.lastOpenCommand < this.openTime * 1000;

        if (value === 1) {
            url = this.closeURL;
        } else {
            url = this.openURL;
        }

        this._httpRequest(
            url,
            "",
            this.http_method,
            function (error, response, responseBody) {
                if (error) {
                    this.log.warn("Error setting targetDoorState: %s", error.message);
                    callback(error);
                } else {
                    this.isStopped = false;
                    if (isStop) {
                        this.log("Stopped while opening");
                        this.stopOpening();
                    } else if (value === 1) {
                        this.log("Started closing");
                        this.simulateClose();
                    } else {
                        this.log("Started opening");
                        this.lastOpenCommand = Date.now();
                        if (this.switchOff) {
                            this.switchOffFunction();
                        }
                        if (this.autoLock) {
                            this.autoLockFunction();
                        }
                        this.simulateOpen();
                    }
                    callback();
                }
            }.bind(this)
        );
    },

    simulateOpen: function () {
        this.isMoving = true;
        this.service
            .getCharacteristic(Characteristic.CurrentDoorState)
            .updateValue(2);

        const pollingTimer = setInterval(() => {
            this._fetchStatus((err, value) => {
                if (!err && value === 0 && !this.isStopped) { // Open
                    this.log("Detected Open state early");
                    clearInterval(pollingTimer);
                    clearTimeout(timeoutTimer);
                    this.service
                        .getCharacteristic(Characteristic.CurrentDoorState)
                        .updateValue(0);
                    this.isMoving = false;
                    this.log("Finished opening");
                }
            });
        }, this.movementPollInterval * 1000);

        const timeoutTimer = setTimeout(() => {
            clearInterval(pollingTimer);
            this.log("Opening time concluded, updating status");
            this._getStatus(() => {
                this.isMoving = false;
                this.log("Finished opening (timeout)");
            });
        }, this.openTime * 1000);

        this.openPollingTimer = pollingTimer;
        this.openTimeoutTimer = timeoutTimer;
    },

    stopOpening: function () {
        clearInterval(this.openPollingTimer);
        clearTimeout(this.openTimeoutTimer);
        this.isMoving = false;
        this.isStopped = true;
        this.lastOpenCommand = 0;
        this.service
            .getCharacteristic(Characteristic.CurrentDoorState)
            .updateValue(4);
        // Deferred so it lands after HomeKit applies the Closed target that triggered the stop
        setImmediate(() => {
            this.service
                .getCharacteristic(Characteristic.TargetDoorState)
                .updateValue(0);
        });
    },

    simulateClose: function () {
        this.isMoving = true;
        this.service
            .getCharacteristic(Characteristic.CurrentDoorState)
            .updateValue(3);

        const pollingTimer = setInterval(() => {
            this._fetchStatus((err, value) => {
                if (!err && value === 1) { // Closed
                    this.log("Detected Closed state early");
                    clearInterval(pollingTimer);
                    clearTimeout(timeoutTimer);
                    this.service
                        .getCharacteristic(Characteristic.CurrentDoorState)
                        .updateValue(1);
                    this.isMoving = false;
                    this.log("Finished closing");
                }
            });
        }, this.movementPollInterval * 1000);

        const timeoutTimer = setTimeout(() => {
            clearInterval(pollingTimer);
            this.log("Closing time concluded, updating status");
            this._getStatus(() => {
                this.isMoving = false;
                this.log("Finished closing (timeout)");
            });
        }, this.closeTime * 1000);
    },

    autoLockFunction: function () {
        this.log("Waiting %s seconds for autolock", this.autoLockDelay);
        setTimeout(() => {
            this.service.setCharacteristic(Characteristic.TargetDoorState, 1);
            this.log("Autolocking...");
        }, this.autoLockDelay * 1000);
    },

    switchOffFunction: function () {
        this.log("Waiting %s seconds for switch off", this.switchOffDelay);
        setTimeout(() => {
            this.log("SwitchOff...");
            this._httpRequest(
                this.closeURL,
                "",
                this.http_method,
                function (error, response, responseBody) { }.bind(this)
            );
        }, this.switchOffDelay * 1000);
    },

    getServices: function () {
        this.informationService = new Service.AccessoryInformation();

        this.informationService
            .setCharacteristic(Characteristic.Manufacturer, this.manufacturer)
            .setCharacteristic(Characteristic.Model, this.model)
            .setCharacteristic(Characteristic.SerialNumber, this.serial)
            .setCharacteristic(Characteristic.FirmwareRevision, this.firmware);

        this.service
            .getCharacteristic(Characteristic.TargetDoorState)
            .on("set", this.setTargetDoorState.bind(this));

        if (this.polling) {
            this._getStatus(function () { });

            setInterval(
                function () {
                    if (!this.isMoving) {
                        this._getStatus(function () { });
                    }
                }.bind(this),
                this.pollInterval * 1000
            );
        } else {
            this.service
                .getCharacteristic(Characteristic.CurrentDoorState)
                .updateValue(1);

            this.service
                .getCharacteristic(Characteristic.TargetDoorState)
                .updateValue(1);
        }

        return [this.informationService, this.service];
    },
};