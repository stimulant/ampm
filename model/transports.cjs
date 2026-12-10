var util = require("util"); // http://nodejs.org/api/util.html
var Transport = require("winston-transport"); // Base class for winston 3 transports.

// Fields winston adds to every log entry; anything else is metadata from the caller.
var RESERVED = ["level", "message", "timestamp", "splat"];

function metaOf(info) {
  var meta = {};
  Object.keys(info).forEach(function (key) {
    if (RESERVED.indexOf(key) === -1) {
      meta[key] = info[key];
    }
  });
  return Object.keys(meta).length ? meta : null;
}

// Hands every log entry at or above its level to a callback. Winston 3 loggers
// do not emit the 'logged' event that ampm's log cache listened for under
// winston 2, so the cache (web console feed, "App went away" history) uses this.
class CallbackTransport extends Transport {
  constructor(opts) {
    super(opts);
    this.name = "callback";
    this._callback = opts.callback;
  }

  log(info, callback) {
    try {
      this._callback(info);
    } catch (e) {
      // Never let a cache problem break logging.
    }
    this.emit("logged", info);
    callback();
  }
}

// Sends each log entry at or above its level as a plain-text email, like
// winston-mail did in ampm 1.7.10. Uses nodemailer directly.
class MailTransport extends Transport {
  constructor(opts) {
    super(opts);
    this.name = "mail";
    var nodemailer = require("nodemailer");
    var secure = !!opts.ssl;
    var transport = {
      host: opts.host,
      // ampm 1.7.10 (emailjs) defaulted to 465 with SSL and 25 without.
      port: opts.port || (secure ? 465 : 25),
      secure: secure,
    };
    if (opts.username) {
      transport.auth = { user: opts.username, pass: opts.password };
    }
    this._transporter = nodemailer.createTransport(transport);
    this._message = { from: opts.from, to: opts.to, subject: opts.subject };
  }

  log(info, callback) {
    var text = String(info.message);
    var meta = metaOf(info);
    if (meta) {
      text += "\n\n" + util.inspect(meta, { depth: 5 });
    }

    this._transporter.sendMail(
      Object.assign({}, this._message, { text: text }),
      function (err) {
        if (err) {
          // Logging this through winston would try to mail it again.
          console.error("ampm: could not send log email: " + err.message);
        }
      }
    );
    this.emit("logged", info);
    callback();
  }
}

module.exports = { CallbackTransport: CallbackTransport, MailTransport: MailTransport };
