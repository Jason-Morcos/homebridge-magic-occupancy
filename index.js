"use strict";

var Service, Characteristic, HomebridgeAPI;

// OccupancyTriggerSwitch is 100% based on https://github.com/nfarina/homebridge-dummy

module.exports = function (homebridge) {
  Service = homebridge.hap.Service;
  Characteristic = homebridge.hap.Characteristic;
  HomebridgeAPI = homebridge;

  // Register
  homebridge.registerAccessory(
    "homebridge-magic-occupancy",
    "MagicOccupancy",
    MagicOccupancy
  );
};

// Keep the v2.2 timer UUIDs and write permissions for existing automations.
function timerCharacteristic(name, uuid) {
  const hap = HomebridgeAPI.hap;
  const formats = hap.Formats || Characteristic.Formats;
  const units = hap.Units || Characteristic.Units;
  const perms = hap.Perms || Characteristic.Perms;
  return new Characteristic(name, uuid, {
    format: formats.UINT64,
    unit: units.SECONDS,
    maxValue: 3600,
    minValue: 0,
    minStep: 1,
    perms: [
      perms.PAIRED_READ || perms.READ,
      perms.PAIRED_WRITE || perms.WRITE,
      perms.NOTIFY,
    ],
  });
}

class MagicOccupancy {
  constructor(log, config) {
    this.log = log;
    this.name = config.name || "MagicOccupancy";
    this.statefulSwitchesCount = Math.max(0, config.statefulSwitchesCount || 0);
    this.triggerSwitchesCount = Math.max(0, config.triggerSwitchesCount || 0);
    this.motionSwitchesCount = Math.max(0, config.motionSwitchesCount || 0);
    this.statefulStayOnSwitchesCount = Math.max(0, config.statefulStayOnSwitchesCount || 0);
    this.triggerStayOnSwitchesCount = Math.max(0, config.triggerStayOnSwitchesCount || 0);
    this.motionStayOnSwitchesCount = Math.max(0, config.motionStayOnSwitchesCount || 0);
    this.stayOccupiedDelay = Math.min(3600, Math.max(0, parseInt(config.stayOccupiedDelay || 0, 10) || 0));
    this.maxOccupationTimeout = Math.max(0, parseInt(config.maxOccupationTimeout || 0, 10) || 0)
    this.ignoreStatefulIfTurnedOnByTrigger = (config.ignoreStatefulIfTurnedOnByTrigger == true);
    this.wasTurnedOnByTriggerSwitch = false;

    this._max_occupation_timer = null;

    this._timer = null;
    this._timer_started = null;
    this._timer_delay = 0;
    this._interval = null;
    this._interval_last_value = 0;
    this._last_occupied_state = false;

    this.switchServices = [];
    this.stayOnServices = [];
    this.occupancyService = new Service.OccupancySensor(this.name);
    this.informationService = new Service.AccessoryInformation()
      .setCharacteristic(Characteristic.Manufacturer, "https://github.com/Jason-Morcos/homebridge-magic-occupancy")
      .setCharacteristic(Characteristic.Model, "2")
      .setCharacteristic(Characteristic.SerialNumber, "JmoMagicOccupancySwitch");
    this.masterShutoffService = null;

    const delay = timerCharacteristic(
      "Post-Activity Timeout Delay",
      "2100006D-0000-1000-8000-0026BB765291"
    );
    this.occupancyService.addCharacteristic(delay);
    delay.setValue(this.stayOccupiedDelay);
    delay.on("change", (event) => {
      this.log("Setting stay occupied delay to:", event.newValue);
      this.stayOccupiedDelay = event.newValue;
    });

    this.timeRemaining = timerCharacteristic(
      "Time Remaining",
      "2000006D-0000-1000-8000-0026BB765291"
    );
    this.occupancyService.addCharacteristic(this.timeRemaining);
    this.timeRemaining.setValue(0);
    this.timeRemaining.on("change", (event) => {
      if (event.newValue === 0 && event.oldValue > 0) {
        this.log('Cancel timer and set occupancy to "NotDetected"');
        this.setOccupancyNotDetected();
      }
    });

    this.cacheDirectory = HomebridgeAPI.user.persistPath();
    this.storage = require("node-persist");
    this.storage.initSync({
      dir: this.cacheDirectory,
      forgiveParseErrors: true,
    });

    /* Make the statefulSwitches */
    this.log.debug("Making " + this.statefulSwitchesCount + " Stateful trigger switchServices");
    for (let i = 0, c = this.statefulSwitchesCount; i < c; i += 1) {
      this.switchServices.push((new OccupancyTriggerSwitch(this, {
          name: "Main Stateful " + i.toString(),
          stayOnOnly: false,
          isTrigger: false,
          isMotion: false,
      }))._service);
    }
    /* Make the triggerSwitches */
    this.log.debug("Making " + this.triggerSwitchesCount + " Trigger trigger switchServices");
    for (let i = 0, c = this.triggerSwitchesCount; i < c; i += 1) {
      this.switchServices.push((new OccupancyTriggerSwitch(this, {
          name: "Main Trigger " + i.toString(),
          stayOnOnly: false,
          isTrigger: true,
          isMotion: false,
      }))._service);
    }
    /* Make the motionSwitches */
    this.log.debug("Making " + this.motionSwitchesCount + " Motion trigger switchServices");
    for (let i = 0, c = this.motionSwitchesCount; i < c; i += 1) {
      this.switchServices.push((new OccupancyTriggerSwitch(this, {
          name: "Main Motion " + i.toString(),
          stayOnOnly: false,
          isTrigger: true,
          isMotion: true,
      }))._service);
    }

    /* Make the statefulStayOnSwitches */
    this.log.debug("Making " + this.statefulStayOnSwitchesCount + " StayOn Stateful trigger switchServices");
    for (let i = 0, c = this.statefulStayOnSwitchesCount; i < c; i += 1) {
      this.stayOnServices.push((new OccupancyTriggerSwitch(this, {
          name: "StayOn Stateful " + i.toString(),
          stayOnOnly: true,
          isTrigger: false,
          isMotion: false,
      }))._service);
    }
    /* Make the triggerStayOnSwitches */
    this.log.debug("Making " + this.triggerStayOnSwitchesCount + " StayOn Trigger trigger switchServices");
    for (let i = 0, c = this.triggerStayOnSwitchesCount; i < c; i += 1) {
      this.stayOnServices.push((new OccupancyTriggerSwitch(this, {
          name: "StayOn Trigger " + i.toString(),
          stayOnOnly: true,
          isTrigger: true,
          isMotion: false,
      }))._service);
    }
    /* Make the motionStayOnSwitches */
    this.log.debug("Making " + this.motionStayOnSwitchesCount + " StayOn Motion trigger switchServices");
    for (let i = 0, c = this.motionStayOnSwitchesCount; i < c; i += 1) {
      this.stayOnServices.push((new OccupancyTriggerSwitch(this, {
          name: "StayOn Motion " + i.toString(),
          stayOnOnly: true,
          isTrigger: true,
          isMotion: true,
      }))._service);
    }

    //Create master shutoff
    if(config.createMasterShutoff == true) {
      this.masterShutoffService = (new MasterShutoffSwitch(this))._service;
    }
  }

  /**
   * startUnoccupiedDelays the countdown timer.
   */
  startUnoccupiedDelay() {
    if(this._last_occupied_state === false) {
      this.setOccupancyNotDetected();
      return;
    }

    this.stop();
    this._timer_started = new Date().getTime();
    this.log("Timer startUnoccupiedDelayed:", this.stayOccupiedDelay);
    if (this.stayOccupiedDelay > 0) {
      this._timer = setTimeout(
        this.setOccupancyNotDetected.bind(this),
        Math.round(this.stayOccupiedDelay * 1000)
      );
      this._timer_delay = this.stayOccupiedDelay;
      this._interval = setInterval(() => {
        var elapsed = (new Date().getTime() - this._timer_started) / 1000,
          newValue = Math.round(this._timer_delay - elapsed);

        if (newValue !== this._interval_last_value) {
          this.timeRemaining.setValue(newValue);
          this._interval_last_value = newValue;
        }
      }, 250);
    } else {
      /* occupancy no longer detected */
      this.setOccupancyNotDetected();
    }
  }

  /**
   * Stops the countdown timer
   */
  stop() {
    if (this._timer) {
      this.log("Delay timer stopped");
      clearTimeout(this._timer);
      clearInterval(this._interval);
      this._timer = null;
      this._timer_started = null;
      this._timer_delay = null;
      this._interval = null;
    }
  }

  setOccupancyDetected() {
    this.stop();
    this._last_occupied_state = true;
    this.occupancyService.setCharacteristic(
      Characteristic.OccupancyDetected,
      Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
    );
    if (this.stayOccupiedDelay) {
      this.timeRemaining.setValue(this.stayOccupiedDelay);
    }

    if(this.maxOccupationTimeout > 0 && this._max_occupation_timer == null) {
      this._max_occupation_timer = setTimeout(
        this.setOccupancyNotDetected.bind(this),
        Math.round(this.maxOccupationTimeout * 1000)
      );
    }
  }

  setOccupancyNotDetected() {
    this._last_occupied_state = false;
    this.wasTurnedOnByTriggerSwitch = false;
    this.stop();
    this.occupancyService.setCharacteristic(
      Characteristic.OccupancyDetected,
      Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED
    );
    if (this.stayOccupiedDelay) {
      this.timeRemaining.setValue(0);
    }

    if(this.maxOccupationTimeout > 0 && this._max_occupation_timer == null) {
      this._max_occupation_timer = setTimeout(
        this.setOccupancyNotDetected.bind(this),
        Math.round(this.maxOccupationTimeout * 1000)
      );
    }

    //Clear max timeout
    if (this._max_occupation_timer != null) {
      this.log("Max occupation timer stopped");
      clearTimeout(this._max_occupation_timer);
      this._max_occupation_timer = null;
    }

    //Turn all switches off
    for (const service of [...this.switchServices, ...this.stayOnServices]) {
      const on = service.getCharacteristic(Characteristic.On);
      if (on.value) {
        on.setValue(false);
      }
    }
  }

  /**
   * Checks all the trigger switchServices to see if any of them are on. If so this
   * Occupancy Sensor will remain "Occupied". This is used as a callback when
   * the "On" state changes on any of the trigger switchServices.
   */
  checkOccupancy() {
    this.log.debug(`checking occupancy. Total: ${this.switchServices.length}`);

    // These local switches have no GET handlers. HAP holds their current
    // values, and Homebridge 2 no longer exposes getValue(callback).
    const previousOccupiedState = this._last_occupied_state;
    const switchesToCheck = previousOccupiedState
      ? this.switchServices.concat(this.stayOnServices)
      : this.switchServices;
    const occupiedSwitchCount = switchesToCheck.filter(
      service => service.getCharacteristic(Characteristic.On).value
    ).length;

    if (occupiedSwitchCount > 0) {
      this.setOccupancyDetected();
    } else if (this._timer === null) {
      this.startUnoccupiedDelay();
    }

    this.log(
      `checkOccupancy result: ${occupiedSwitchCount}. Previous occupied state: ${previousOccupiedState}, current: ${this._last_occupied_state}`
    );
  }

  /**
   * Homebridge function to return all the Services associated with this
   * Accessory.
   *
   * @returns {*[]}
   */
  getServices() {
    var services = [this.occupancyService, this.informationService];
    if(this.masterShutoffService != null) {
      services.push(this.masterShutoffService);
    }

    return services.concat([...this.switchServices, ...this.stayOnServices]);
  }
}

class OccupancyTriggerSwitch {
  constructor(occupancySensor, config) {
    this.log = occupancySensor.log;
    this.occupancySensor = occupancySensor;
    this.name = occupancySensor.name + " " + config.name;
    this.stayOnOnly = config.stayOnOnly;
    this.isMotion = config.isMotion;
    this.isTrigger = config.isTrigger || config.isMotion;
    this.stateful = !config.isTrigger;
    this.time = 2000;
    this.timer = null;
    this._service = new Service.Switch(this.name, this.name);

    this.cacheDirectory = occupancySensor.cacheDirectory;
    this.storage = occupancySensor.storage;

    this._service.getCharacteristic(Characteristic.On)
      .on('set', this._setOn.bind(this));

    if (this.stateful) {
      var cachedState = this.storage.getItemSync(this.name);
      if((cachedState === undefined) || (cachedState === false)) {
        this._service.setCharacteristic(Characteristic.On, false);
      } else {
        this._service.setCharacteristic(Characteristic.On, true);
      }
    }
  }

  _setOn(on, callback) {
    //Early return to break out on shutoff events when all switches are shutoff (like if master shutoff is triggered)
    if(!on && this.occupancySensor._last_occupied_state === false) {
      this.log("Setting " + this.name + " to off and bypassing all events");
      callback();
      return;
    }

    //If we're being turned on by a non-stateful switch, we need to know that - this means we should disable stateful switches
    if(on && this.occupancySensor._last_occupied_state === false && this.isTrigger && !this.stayOnOnly) {
      //Non-stateful switches
      this.occupancySensor.wasTurnedOnByTriggerSwitch = true;
      this.log("Setting wasTurnedOnByTriggerSwitch to true due to " + this.name);
    }

    this.log.debug("Setting switch " + this.name + " to " + on);

    //After a delay, if we were turned on by a trigger switch flip me back off
    if(!this.isMotion) {
      clearTimeout(this.timer)
      this.timer = setTimeout(function() {
        var treatStateful = this.stateful;
        if(this.stateful && this.occupancySensor.wasTurnedOnByTriggerSwitch && this.occupancySensor.ignoreStatefulIfTurnedOnByTrigger) {
          this.log("Treating stateful action to " + this.name + " as trigger due to wasTurnedOnByTriggerSwitch and ignoreStatefulIfTurnedOnByTrigger");
          treatStateful = false;
        }

        if (!treatStateful && on) {
          this._service.setCharacteristic(Characteristic.On, false);
        }
      }.bind(this), this.time);
    }

    callback();

    //Only dispatch appropriate events - all events from non stay-on and only from stay ons when on
    if(!this.stayOnOnly || this.occupancySensor._last_occupied_state === true) {
      setTimeout(function() {
        this.occupancySensor.checkOccupancy();
      }.bind(this), 10);
    }
  }
}


class MasterShutoffSwitch {
  constructor(occupancySensor) {
    this.log = occupancySensor.log;
    this.occupancySensor = occupancySensor;
    this.name = occupancySensor.name + " Master Shutoff";
    this._service = new Service.Switch(this.name, this.name);

    this.cacheDirectory = occupancySensor.cacheDirectory;
    this.storage = occupancySensor.storage;

    this._service.setCharacteristic(Characteristic.On, false);
    this._service.getCharacteristic(Characteristic.On)
      .on('set', this._setOn.bind(this));

  }

  _setOn(on, callback) {


    if(on) {
      this.log("Setting master shutoff switch to on, killing everything");

      setTimeout(function() {
        this.occupancySensor.setOccupancyNotDetected();
        this._service.setCharacteristic(Characteristic.On, false);
      }.bind(this), 1);

    }




    callback();
  }
}
