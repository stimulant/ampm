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

// The text mail and Slack send for a log entry: the message, then any metadata.
function entryText(info) {
  var text = String(info.message);
  var meta = metaOf(info);
  return meta ? text + "\n\n" + util.inspect(meta, { depth: 5 }) : text;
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
    this._transporter.sendMail(
      Object.assign({}, this._message, { text: entryText(info) }),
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

// Slack cuts message text at 40,000 characters (and folds long ones behind "Show more").
// Stay under it with room for escaping, so "App went away" keeps its newest log lines.
var SLACK_MAX_BODY = 35000;

// Slack mrkdwn treats &, < and > as control characters.
function slackEscape(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Posts each log entry at or above its level to a Slack incoming webhook, with
// the same text the mail transport sends. Uses Node's built-in fetch. A failed
// post is reported on stderr and otherwise ignored.
class SlackTransport extends Transport {
  constructor(opts) {
    super(opts);
    this.name = "slack";
    var url = opts.webhookUrl;
    // The config loader turns an unset %ENV_VAR% into the string "undefined".
    if (typeof url !== "string" || !/^https?:\/\/\S+$/i.test(url)) {
      throw new Error(
        "logging.slack.webhookUrl is missing or is not an http(s) URL" +
          (url === "undefined" ? " (is its environment variable set?)" : "")
      );
    }
    this._url = url;
    this._subject = opts.subject;
    this._timeout = opts.timeout || 10000;
  }

  log(info, callback) {
    try {
      var text = entryText(info);
      if (text.length > SLACK_MAX_BODY) {
        text = text.slice(0, SLACK_MAX_BODY) + "\n... (truncated)";
      }
      // Keep the entry inside one code block even if it contains ``` (a zero-width space splits it).
      text = slackEscape(text).replace(/```/g, "`\u200b``");

      this._post({
        text: "*" + slackEscape(this._subject) + "*\n```" + text + "```",
      });
    } catch (e) {
      console.error("ampm: could not post log to Slack: " + e.message);
    }
    this.emit("logged", info);
    callback();
  }

  _post(payload) {
    // Logging failures through winston would try to post them again, and the
    // webhook URL is a secret, so report them on stderr without it.
    fetch(this._url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this._timeout),
    })
      .then(function (res) {
        if (!res.ok) {
          return res.text().then(function (body) {
            console.error(
              "ampm: Slack webhook returned " + res.status + ": " + body.slice(0, 200)
            );
          });
        }
      })
      .catch(function (err) {
        var cause = err.cause ? " (" + (err.cause.code || err.cause.message) + ")" : "";
        console.error("ampm: could not post log to Slack: " + err.message + cause);
      });
  }
}

module.exports = {
  CallbackTransport: CallbackTransport,
  MailTransport: MailTransport,
  SlackTransport: SlackTransport,
};
