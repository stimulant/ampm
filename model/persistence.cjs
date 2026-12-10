var child_process = require("child_process"); // http://nodejs.org/api/child_process.html
var os = require("os"); // http://nodejs.org/api/os.html
var path = require("path"); //http://nodejs.org/api/path.html
var fs = require("fs-extra"); // Enhanced file system with recursive directory creation. https://github.com/jprichardson/node-fs-extra

var _ = require("lodash"); // Utilities. http://underscorejs.org/
_.str = require("underscore.string");
var moment = require("moment"); // Date processing. http://momentjs.com/
var Backbone = require("backbone"); // Data model utilities. http://backbonejs.org/
var cron = require("node-cron"); // Schedule processing.
var cronParser = require("cron-parser"); // Cron string parsing.
var kill = require('tree-kill');

var BaseModel = require("./baseModel.cjs").BaseModel;

// Startup and shutdown the app on demand and on schedule.
exports.Persistence = BaseModel.extend({
  defaults: {
    // The command to run to launch the client, relative to server.js.
    // {config} will be replaced with the contents of the config file.
    launchCommand: "",

    // The command to run to launch a parallel process, relative to
    // server.js. {config} will be replaced with the contents of the config
    // file. This process will be stopped and started at the same time as the
    // main process.
    sideCommand: "",

    // A command to run after the first heartbeat to do any additional
    // system configuration.
    postLaunchCommand: "",

    // Restart the app if it doesn't start up in this much time. Set to
    // zero (default) to allow the app to take forever to start up.
    startupTimeout: 0,

    // Restart the app this many seconds of no heartbeat messages. Set to
    // zero (default) to never restart due to lack of heartbeats.
    heartbeatTimeout: 0,

    // Restart the app if ampm detects the process has exited outside of
    // a regular shutdown command
    restartOnProcessExit: false,

    // Restart the machine after this many app restarts.
    restartMachineAfter: Infinity,

    // Shut down the app on this schedule -- see cronmaker.com for the format.
    shutdownSchedule: null,

    // Shut down the PC on this schedule -- see cronmaker.com for the format.
    shutdownPcSchedule: null,

    // Start up the app on this schedule -- see cronmaker.com for the format.
    startupSchedule: null,

    // Restart the app on this schedule -- see cronmaker.com for the format.
    restartSchedule: null,

    // Restart the PC on this schedule -- see cronmaker.com for the format.
    restartPcSchedule: null,

    // How many times the app has been restarted.
    restartCount: 0,

    // Restart the app if it uses more than this much memory.
    maxMemory: Infinity,

    // Whether to let ampm crash if an unhandled exception is encountered.
    exitOnError: true,
  },

  // The spawned application process.
  _appProcess: null,
  // The spawned side process.
  _sideProcess: null,

  // The first heartbeat since startup, in ms since epoch.
  _firstHeart: null,
  // The most recent heartbeat, in ms since epoch.
  _lastHeart: null,

  // The timeout which restarts the app if no heartbeat is received in heartbeatTimeout seconds.
  _restartTimeout: null,
  // Flag indicating a shutdown was requested but not yet completed.
  _isShuttingDown: false,
  // Flag indicating that a startup was requested but not yet completed.
  _isStartingUp: false,
  // A callback which is passed to startApp(), fired when it's started.
  _startupCallback: null,

  // The timeout which shuts down the app on the appointed schedule.
  _shutdownSchedule: null,
  _shutDownInterval: null,
  // The timeout which shuts down the PC on the appointed schedule.
  _shutdownPcSchedule: null,
  _shutDownPcInterval: null,
  // The timeout which starts up the app on the appointed schedule.
  _startupSchedule: null,
  _startupInterval: null,
  // The timeout which restarts the app on the appointed schedule.
  _restartSchedule: null,
  _restartInterval: null,
  // The timeout which restarts the PC on the appointed schedule.
  _restartPcSchedule: null,
  _restartPcInterval: null,

  initialize: function () {
    BaseModel.prototype.initialize.apply(this);

    // Desktop apps will send hearts over OSC.
    $$network.transports.oscFromApp.on("heart", _.bind(this._onHeart, this));
    $$network.transports.oscFromApp.on(
      "restart",
      _.bind(this.restartApp, this)
    );

    // Web apps will send them over the app socket.
    // Updated to use modern Socket.IO API (removed .sockets)
    $$network.transports.socketToApp.on(
      "connection",
      _.bind(function (socket) {
        socket.on("heart", _.bind(this._onHeart, this));
        socket.on("restart", _.bind(this.restartApp, this));
        socket.emit("config", $$consoleState.fullConfig());
        socket.on("configRequest", function () {
          socket.emit("configRequest", $$consoleState.fullConfig());
        });
      }, this)
    );

    this._initSchedules();
  },

  boot: function () {
    if ($$serverState.get("runApp")) {
      this.startApp();
    } else {
      logger.warn("App was shut down last time, launch it from the console.");
    }
  },

  // Initialize the various cron schedules.
  _initSchedules: function () {
    // Shutdown on schedule.
    if (this.get("shutdownSchedule")) {
      if (this._shutdownInterval) {
        this._shutdownInterval.stop();
      }

      this._shutdownInterval = cron.schedule(
        this.get("shutdownSchedule"),
        _.bind(function () {
          logger.info("App shutdown time has arrived. " + new Date());
          this.set("restartCount", 0);
          this.shutdownApp();
        }, this),
        { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      );
    }

    // Shutdown PC on schedule.
    if (this.get("shutdownPcSchedule")) {
      if (this._shutdownPcInterval) {
        this._shutdownPcInterval.stop();
      }

      this._shutdownPcInterval = cron.schedule(
        this.get("shutdownPcSchedule"),
        _.bind(function () {
          logger.info("Machine shutdown time has arrived. " + new Date());
          this.set("restartCount", 0);
          this.shutdownMachine();
        }, this),
        { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      );
    }

    // Start up on schedule.
    if (this.get("startupSchedule")) {
      if (this._startupInterval) {
        this._startupInterval.stop();
      }

      this._startupInterval = cron.schedule(
        this.get("startupSchedule"),
        _.bind(function () {
          logger.info("App startup time has arrived. " + new Date());
          if (!$$serverState.get("runApp")) {
            logger.info("Startup disabled by console.");
            return;
          }

          this.set("restartCount", 0);
          this.startApp();
        }, this),
        { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      );
    }

    // Restart app on schedule.
    if (this.get("restartSchedule")) {
      if (this._restartInterval) {
        this._restartInterval.stop();
      }

      this._restartInterval = cron.schedule(
        this.get("restartSchedule"),
        _.bind(function () {
          if (this._isStartingUp || this._isShuttingDown) {
            return;
          }

          logger.info("App restart time has arrived. " + new Date());
          if (!$$serverState.get("runApp")) {
            logger.info("Startup disabled by console.");
            return;
          }

          this.set("restartCount", 0);
          this.restartApp();
        }, this),
        { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      );
    }

    // Restart machine on schedule.
    if (this.get("restartPcSchedule")) {
      if (this._restartPcInterval) {
        this._restartPcInterval.stop();
      }

      this._restartPcInterval = cron.schedule(
        this.get("restartPcSchedule"),
        _.bind(function () {
          logger.info("Machine restart time has arrived. " + new Date());

          this.restartMachine();
        }, this),
        { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      );
    }
  },

  // Determine whether the app should be running, based on the cron schedules.
  _shouldBeRunning: function () {
    var startupCron = this.get("startupSchedule");
    var shutdownCron = this.get("shutdownSchedule");

    if (!startupCron || !shutdownCron) {
      return true;
    }

    try {
      const options = { tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
      var lastStartup = cronParser
        .CronExpressionParser.parse(startupCron, options)
        .prev()
        .toDate()
        .getTime();
      var lastShutdown = cronParser
        .CronExpressionParser.parse(shutdownCron, options)
        .prev()
        .toDate()
        .getTime();
      return lastStartup > lastShutdown;
    } catch (err) {
      // Use logger if available, otherwise console.error
      if (typeof logger !== "undefined" && logger.error) {
        logger.error(
          "Error parsing cron expression in _shouldBeRunning: " +
            err +
            " StartupCron: " +
            startupCron +
            " ShutdownCron: " +
            shutdownCron
        );
      } else {
        console.error(
          "Error parsing cron expression in _shouldBeRunning: " +
            err +
            " StartupCron: " +
            startupCron +
            " ShutdownCron: " +
            shutdownCron
        );
      }
      // Default to true if parsing fails to avoid unintended shutdowns
      return true;
    }
  },

  // Handle heartbeat messages from the app.
  _onHeart: function (message) {
    this._resetRestartTimeout(this.get("heartbeatTimeout"));
    if (!this._lastHeart) {
      this._isStartingUp = false;
      this._firstHeart = Date.now();
      logger.info("App started on PID " + this.processId() + ".");

      if (this.get("postLaunchCommand")) {
        // Run through the shell, as ampm 1.7.10 did, so shell built-ins such as
        // "start" work, and aren't mistaken for a start.bat in the working folder.
        child_process.exec(
          this.get("postLaunchCommand"),
          function (error, stdout) {
            console.log(error, stdout);
          }
        );
      }

      if (this._startupCallback) {
        this._startupCallback();
        this._startupCallback = null;
      }
    }

    this._lastHeart = Date.now();
    this.trigger("heart");
  },

  // Cancel and reset the timeout that restarts the app.
  _resetRestartTimeout: function (time) {
    clearTimeout(this._restartTimeout);
    if (!time) {
      return;
    }
    if (!this._isShuttingDown) {
      this._restartTimeout = setTimeout(
        _.bind(this._onRestartTimeout, this),
        time * 1000
      );
    }
  },

  // When a heartbeat hasn't been received for a while, restart the app or the whole machine.
  _onRestartTimeout: function () {
    var that = this;

    // Save a screenshot.
    if ($$logging.get("screenshots").enabled) {
      var filename = $$logging
        .get("screenshots")
        .filename.replace("{date}", moment().format("YYYYMMDDhhmmss"));
      logger.info("Saving screenshot to " + filename);

      var winCmd = path.join(__dirname, "../tools", "nircmd.exe");
      var winArgs = ["savescreenshotfull", filename];

      var macCmd = "/usr/sbin/screencapture";
      var macArgs = ["-x", "-t", "jpg", "-C", filename];

      var cmd = process.platform === "win32" ? winCmd : macCmd;
      var args = process.platform === "win32" ? winArgs : macArgs;

      var screenshot = child_process.spawn(cmd, args);
      screenshot.on("close", function (code, signal) {
        logger.info("Screenshot saved, restarting.");
        restart();
      });
    } else {
      restart();
    }

    function restart() {
      var restartCount = that.get("restartCount");
      restartCount++;

      var logList = "App went away: " + restartCount + " times\n\n";
      _.each($$logging.get("logCache"), function (log) {
        logList += log.time + " " + log.level + ": " + log.msg + "\n";
      });
      logger.error(logList);

      that.trigger("crash");

      if (restartCount >= that.get("restartMachineAfter")) {
        logger.info(
          "Already restarted app " +
            that.get("restartMachineAfter") +
            " times, rebooting machine."
        );
        that.restartMachine();
        return;
      }

      that.set("restartCount", restartCount);
      that._isStartingUp = false;
      that._isShuttingDown = false;
      that.restartApp();
    }
  },

  processId: function () {
    return this._appProcess ? this._appProcess.pid : 0;
  },

  sideProcessId: function () {
    return this._sideProcess ? this._sideProcess.pid : 0;
  },

  // Kill the app process.
  shutdownApp: function (callback) {
    logger.info("Shutting down the app with PID " + this.processId());
    if (this._isShuttingDown || this._isStartingUp) {
      return;
    }

    this._isShuttingDown = true;

    // See if the app is running.
    if (!this.processId() && !this.sideProcessId()) {
      logger.info("Could not find PID running, app is already dead");
      this._isShuttingDown = false;
      // Nope, not running.
      if (callback) {
        callback();
      }

      return;
    }

    // Kill the app and any child processes.
    clearTimeout(this._restartTimeout);
    kill(this.processId());
    if (this._sideProcess) {
      kill(this.sideProcessId()); 
    }

    // Check on an interval to see if it's dead.
    var check = setInterval(
      _.bind(function () {
        if (this.processId() || this.sideProcessId()) {
          // logger.info("App " + this.processId() + " is still running, check again" );
          return;
        }

        clearInterval(check);
        logger.info("App shut down by force.");
        this._isShuttingDown = false;
        if (callback) {
          callback();
        }
      }, this),
      250
    );
  },

  // Start the app process.
  startApp: function (force, callback) {
    // Don't start if we're waiting for it to finish starting already.
    var should = !this._isStartingUp;

    // Don't start if we're outside the schedule, unless requested by the console.
    should = should && (this._shouldBeRunning() || force === true);

    // Don't start if it's already running.
    should = should && !this.processId();

    // Don't start if there's no start command.
    should = should && this.get("launchCommand");

    if (!should) {
      return;
    }

    if (this.get("startupTimeout")) {
      this._isStartingUp = true;
    }

    if (this.processId()) {
      // It's already running.
      this._isStartingUp = false;
      if (callback) {
        callback(true);
      }

      return;
    }

    this._lastHeart = null;
    this._firstHeart = null;
    this._startupCallback = callback;

    var parts = this._parseCommand(this.get("launchCommand"));

    // Start the app.
    logger.info("App starting up.");
    this._appProcess = this._spawnCommand(parts);
    if (this._appProcess) {
      this._appProcess
        .on(
          "exit",
          _.bind(function () {
            var pid = this.processId();
            this._appProcess = null;
            if (!this._isShuttingDown && this.get("restartOnProcessExit")) {
              logger.error("Application (PID " + pid + ") exited unexpectedly!");
              logger.info("Attempting to restart application.");
              this.startApp();
            }
          }, this)
        )
        .on(
          "error",
          _.bind(function (err) {
            logger.error(
              "Application could not be started. Is the launchCommand path correct? " +
                err.message
            );
            this._appProcess = null;
          }, this)
        );
    }
    this._resetRestartTimeout(this.get("startupTimeout"));

    if (!this.get("sideCommand")) {
      return;
    }

    // Start the side process.
    parts = this._parseCommand(this.get("sideCommand"));
    this._sideProcess = this._spawnCommand(parts);
    if (this._sideProcess) {
      this._sideProcess
        .on(
          "exit",
          _.bind(function () {
            this._sideProcess = null;
          }, this)
        )
        .on(
          "error",
          _.bind(function (err) {
            logger.error("Side process could not be started. " + err.message);
            this._sideProcess = null;
          }, this)
        );
    }
  },

  // Spawn a parsed command (see _parseCommand). Executables are started directly,
  // so the tracked PID is the app's own. Windows .bat/.cmd files need a shell, which
  // Node requires for them since CVE-2024-27980; every part is quoted so paths with
  // spaces survive. Returns the child process, or null if it could not be spawned.
  _spawnCommand: function (parts) {
    var cwd = path.dirname(parts[0]);
    if (!fs.existsSync(cwd)) {
      cwd = process.cwd();
    }

    var options = { cwd: cwd, stdio: "ignore", windowsHide: false };
    var ext = path.extname(parts[0]).toLowerCase();
    var needsShell =
      process.platform === "win32" && (ext === ".bat" || ext === ".cmd");

    try {
      if (needsShell) {
        var line = parts
          .map(function (p) {
            return '"' + String(p).replace(/"/g, '""') + '"';
          })
          .join(" ");
        return child_process.spawn(line, _.extend(options, { shell: true }));
      }
      return child_process.spawn(parts[0], parts.slice(1), options);
    } catch (err) {
      logger.error(
        "Could not start " + parts[0] + ". Is the command path correct? " + err.message
      );
      return null;
    }
  },

  // Given a command line, parse into an array where the first item is the executable and the rest are the arguments.
  // cmd = "'my command' arg1 arg2 'long arg' {config}"
  _parseCommand: function (cmd) {
    cmd = cmd.replace(/\\ /g, "___save___");
    var split = cmd.split(" ");
    split.forEach((p, i) => (split[i] = p.replace(/___save___/g, " ")));
    var parts = [];
    var i = 0;
    while (i < split.length) {
      var part = split[i];
      var first = part[0];
      if ((first == "'" || first == '"') && part.length > 1 && part[part.length - 1] == first) {
        // A quoted part with no spaces, e.g. "C:\app\app.exe".
        part = part.substr(1, part.length - 2);
      } else if (first == "'" || first == '"') {
        part = part.substr(1);
        var j = i + 1;
        while (j < split.length) {
          part += " " + split[j];
          var last = part[part.length - 1];
          if (last == first) {
            part = part.substr(0, part.length - 1);
            i = j;
            break;
          }

          j++;
        }
      }

      if (part == "{config}") {
        part = JSON.stringify($$config);
      }

      parts.push(part);
      i++;
    }

    parts[0] = path.resolve(parts[0]);
    return parts;
  },

  // Kill the app process, then start it back up.
  restartApp: function (force, callback) {
    this.shutdownApp(
      _.bind(function () {
        this.startApp(force, callback);
      }, this)
    );
  },

  // Shut down the whole PC.
  shutdownMachine: function () {
    // Thinking we should just never do this, disabling the code for now.
    return;

    if (this._isShuttingDown) {
      return;
    }
    this._isShuttingDown = true;

    // Shutdown but wait a bit to log things.
    // -S - shutdown local machine
    // -C - shutdown message
    // -T 0 - shutdown now
    // -F - don't wait for anything to shut down gracefully
    var winCmd = 'shutdown -S -T 0 -F -C "ampm shutdown"';
    var macCmd = "shutdown now";
    var cmd = process.platform === "win32" ? winCmd : macCmd;
    setTimeout(child_process.exec(cmd), 3000);
  },

  // Reboot the whole PC.
  restartMachine: function () {
    if (this._isShuttingDown) {
      return;
    }
    this._isShuttingDown = true;

    // Restart but wait a bit to log things.
    // -R - restart
    // -C - shutdown message
    // -T 0 - shutdown now
    // -F - don't wait for anything to shut down gracefully
    var winCmd = 'shutdown -R -T 0 -F -C "ampm restart"';
    var macCmd = "shutdown -r now";
    var cmd = process.platform === "win32" ? winCmd : macCmd;
    setTimeout(child_process.exec(cmd), 3000);
  },

  // Restart the ampm server via node-administrator.
  restartServer: function () {
    // This should cause nodemon to reboot us.
    logger.info("Triggering server restart.");
    fs.writeFile("ampm-restart.json", new Date().getTime());
  },

  checkMemory: function (memory) {
    if (this.get("maxMemory") > 0 && memory > this.get("maxMemory")) {
      logger.error(
        "App memory is " +
          memory +
          ", max is set to " +
          this.get("maxMemory") +
          ", restarting."
      );
      this.restartApp();
    }
  },
});
