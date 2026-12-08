/* Timetable for SNCF train Module */
/* Magic Mirror
* Module: MMM-SNCF
*
* By Jerome Van Oost & abrochet
* MIT Licensed.
*/
const NodeHelper = require("node_helper");
const unirest = require('unirest');
const moment = require('moment');

module.exports = NodeHelper.create({
    updateTimer: "",
    start: function () {
        this.started = false;
        console.log("\r\nMMM-SNCF- NodeHelper started");
    },

    /* updateTimetable(transports)
		* Calls processTransports on succesfull response.
	*/
    updateTimetable: function () {
        var url = "https://api.navitia.io/v1/coverage/" + (this.config.coverage || "sncf") + "/journeys?from=" + encodeURIComponent(this.config.departureStationUIC) + "&to=" + encodeURIComponent(this.config.arrivalStationUIC) + "&datetime=" + moment().toISOString() + "&count=" + this.config.numberDays + "&max_nb_transfers=" + this.config.maxNbTransfers + "&data_freshness=realtime";

        if (this.config.debugging) console.log(url);

        var self = this;
        var retry = false;

        // calling this API
        var request = unirest.get(url);

        request.headers({
            'Authorization': (this.config.apiKey),
        });

        // from the documentation of the api, it'll be mandatory in next version of the api
        request.end(function (r) {
            if (r.error) {
                // Always log API errors (bad token, unknown station, wrong coverage...)
                console.log("MMM-SNCF : " + r.error + (r.body && r.body.error ? " - " + JSON.stringify(r.body.error) : (r.body && r.body.message ? " - " + r.body.message : "")));
                if (self.config.debugging) {
                    console.log(self.name + " : " + r.error);
                    console.log(r.body); // Display error
                }
                retry = true;
            } else {
                self.processTransports(r.body);
            }

            if (retry) {
                console.log("retrying");
                self.scheduleUpdate((self.loaded) ? -1 : self.config.retryDelay);
            }
        });
    },

    /* getSectionDisruption(ride, disruptions)
        * Returns the disruption impacting this section at its departure stop, or null.
        * { status: "delayed" | "deleted" | ..., cause: string, effect: string }
    */
    getSectionDisruption: function (ride, disruptions) {
        if (!disruptions || !disruptions.length) return null;

        var links = [].concat(
            (ride.display_informations && ride.display_informations.links) || [],
            ride.links || []
        );
        var ids = links.filter(function (l) { return l.type == "disruption"; }).map(function (l) { return l.id; });
        if (!ids.length) return null;

        var fromStopPoint = ride.from && ride.from.stop_point ? ride.from.stop_point : null;
        var fromStopPointId = fromStopPoint ? fromStopPoint.id : null;
        var fromStopAreaId = fromStopPoint && fromStopPoint.stop_area ? fromStopPoint.stop_area.id : (ride.from && ride.from.stop_area ? ride.from.stop_area.id : null);

        for (var i = 0; i < disruptions.length; i++) {
            var d = disruptions[i];
            if (ids.indexOf(d.id) < 0 && ids.indexOf(d.disruption_id) < 0) continue;

            var objects = d.impacted_objects || [];
            for (var j = 0; j < objects.length; j++) {
                var stops = objects[j].impacted_stops || [];
                for (var k = 0; k < stops.length; k++) {
                    var sp = stops[k].stop_point || {};
                    var match = (fromStopPointId && sp.id == fromStopPointId) ||
                        (fromStopAreaId && sp.stop_area && sp.stop_area.id == fromStopAreaId);

                    if (match) {
                        // only relevant if our departure stop is actually affected
                        if (stops[k].departure_status == "unchanged" || stops[k].stop_time_effect == "unchanged") return null;

                        return {
                            status: stops[k].departure_status || stops[k].stop_time_effect || "",
                            cause: stops[k].cause || d.cause || "",
                            effect: d.severity ? d.severity.effect : ""
                        };
                    }
                }
            }
        }

        return null;
    },

    /* processTransports(data)
        * Uses the received data to set the various values.
    */
    processTransports: function (data) {
        this.transports = [];

        var self = this;

        moment.locale(this.config.lang);

        // we don't want to return too much trains
        responseInJson = data.journeys;

        // we search if there are disruptions
        if (data.disruptions) {
            disruptions = data.disruptions;
        }
        else {
            disruptions = 0;
        }

        for (var i = 0; i < responseInJson.length; i++) {
            var nextTrain = responseInJson[i];

            if (nextTrain !== undefined) {
                // Parcours des trajets (Train + attente)
                for (var j = 0; j < nextTrain.sections.length; j++) {
                    var ride = nextTrain.sections[j];

                    if (ride.mode != "walking") {
                        var NAVITIA_FORMAT = "YYYYMMDDTHHmmss";
                        var realDeparture = ride.departure_date_time ? moment(ride.departure_date_time, NAVITIA_FORMAT) : null;
                        var baseDeparture = ride.base_departure_date_time ? moment(ride.base_departure_date_time, NAVITIA_FORMAT) : realDeparture;

                        // Delay at OUR departure stop, computed from real vs theoretical time of this section
                        var delay = 0;
                        if (realDeparture && baseDeparture) {
                            delay = Math.max(0, realDeparture.diff(baseDeparture, "minutes"));
                        }

                        var disruptionInfo = self.getSectionDisruption(ride, disruptions);
                        var state = "";

                        if (disruptionInfo !== null && disruptionInfo.status == "deleted") {
                            state = "NO_SERVICE";
                        }
                        else if (delay > 0) {
                            state = "DELAYED";
                        }

                        if (this.config.debugging) console.log("Departure : " + ride.departure_date_time + " / base : " + ride.base_departure_date_time + " / delay : " + delay + " / state : " + state);

                        this.transports.push({
                            name: ride.display_informations !== undefined ? ride.display_informations.commercial_mode + " N°" + (ride.display_informations.trip_short_name || ride.display_informations.headsign) : "ND",
                            type: ride.type,
                            date: ride.type != "waiting" && realDeparture ? realDeparture.format(this.config.dateFormat) : null,
                            originalDate: ride.type != "waiting" && baseDeparture ? baseDeparture.format(this.config.dateFormat) : null,
                            destination: self.findDestination(ride),
                            duration: self.timeFormatting(ride.duration / 60), // duration in minutes
                            delay: self.timeFormatting(delay),
                            disruptionInfo: disruptionInfo,
                            state: state,
                            endOfJourney: self.isEndOfTheDay(ride.to),
                            c02: self.c02Emission(ride.co2_emission.unit, ride.co2_emission.value),
                        });
                    }
                }
            }
        }

        if (this.config.debugging) console.log("Length transport : " + this.transports.length);

        this.loaded = true;

        this.sendSocketNotification("TRAINS", {
            id: this.config.id,
            transports: this.transports
        });
    },

    /* scheduleUpdate()
        * Schedule next update.
        * argument delay number - Milliseconds before next update. If empty, this.config.updateInterval is used.
    */
    scheduleUpdate: function (delay) {
        var nextLoad = this.config.updateInterval;

        if (typeof delay !== "undefined" && delay > 0) {
            if (this.config.debugging) console.log("Delay : " + delay);
            nextLoad = delay;
        }

        var self = this;

        clearTimeout(this.updateTimer);

        this.updateTimer = setInterval(function () {
            self.updateTimetable();
        }, nextLoad);
    },

    socketNotificationReceived: function (notification, payload) {
        if (payload.debugging) {
            console.log("Notif received: " + notification);
            console.log(payload);
        }

        const self = this;

        if (notification === 'CONFIG' && this.started == false) {
            this.config = payload;
            this.started = true;
            self.scheduleUpdate(this.config.initialLoadDelay);
        }
    },

    c02Emission: function (unit, c02) {
        if (unit == "gEC" && c02 > 0) {
            var emission = c02 / 1000;

            return emission.toFixed(2) + " kg";
        }

        return c02;
    },

    timeFormatting: function (totalMinutes) {
        if (totalMinutes >= 60) {
            var hours = Math.floor(totalMinutes / 60);
            var minutes = totalMinutes % 60;

            return hours + " h " + minutes + " min";
        }
        else if (totalMinutes > 0) {
            return totalMinutes + " min";
        }

        return null;
    },

    findDestination: function (ride) {
        var destination = "";

        if (ride.from !== undefined && ride.to !== undefined) {
            if (ride.from.embedded_type == "stop_area") {
                destination += ride.from.stop_area.name;
            }
            else if (ride.from.embedded_type == "stop_point") {
                destination += ride.from.stop_point.name;
            }

            destination += " -> ";

            if (ride.to.embedded_type == "stop_area") {
                destination += ride.to.stop_area.name;
            }
            else if (ride.to.embedded_type == "stop_point") {
                destination += ride.to.stop_point.name;
            }

            if (this.config.debugging) console.log("Destination : " + destination);
        }

        return destination;
    },

    isEndOfTheDay: function (to) {
        if (to !== undefined) {
            var id = null;

            if (to.embedded_type == "stop_area" && to.stop_area !== undefined) {
                if (this.config.debugging) console.log("Station code : " + to.stop_area.id);

                id = to.stop_area.id;
            }
            else if (to.embedded_type == "stop_point" && to.stop_point.stop_area !== undefined) {
                if (this.config.debugging) console.log("Station code : " + to.stop_point.stop_area.id);

                id = to.stop_point.stop_area.id;
            }

            if (this.config.arrivalStationUIC == id) {
                return "END_JOURNEY";
            }
        }

        return "NOT_END_JOURNEY";
    }
});
