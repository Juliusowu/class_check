/* Student GPS check-in page. */
(function () {
  "use strict";

  var root = document.querySelector("[data-checkin]");
  if (!root || root.getAttribute("data-state") !== "open") return;

  var fields = {
    fullName: document.getElementById("full_name"),
    studentCode: document.getElementById("student_code"),
    phone: document.getElementById("phone"),
    email: document.getElementById("email"),
  };
  var button = document.querySelector(root.getAttribute("data-submit-btn"));
  var result = document.querySelector(root.getAttribute("data-result"));
  var label = button ? button.querySelector("[data-label]") : null;
  var csrfMeta = document.querySelector('meta[name="csrf-token"]');
  if (!button || !result || !csrfMeta || !fields.fullName || !fields.studentCode) return;

  var fieldList = [fields.fullName, fields.studentCode, fields.phone, fields.email];
  var csrfToken = csrfMeta.getAttribute("content");
  var endpoint = window.location.pathname;
  var defaultLabel = label ? label.textContent : "Check in";
  var busy = false;

  function setResult(tone, title, message, details) {
    result.innerHTML = "";
    result.className = "checkin-result checkin-result--" + tone;
    result.hidden = false;

    var icon = document.createElement("span");
    icon.className = "checkin-result__icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML =
      tone === "success" || tone === "late"
        ? '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>'
        : '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>';

    var text = document.createElement("div");
    text.className = "checkin-result__text";

    var heading = document.createElement("strong");
    heading.textContent = title;
    text.appendChild(heading);

    var paragraph = document.createElement("p");
    paragraph.textContent = message;
    text.appendChild(paragraph);

    if (details) {
      var meta = document.createElement("small");
      meta.textContent = details;
      text.appendChild(meta);
    }

    result.appendChild(icon);
    result.appendChild(text);
  }

  function setBusy(isBusy, text) {
    busy = isBusy;
    button.classList.toggle("is-loading", isBusy);
    button.disabled = isBusy;
    fieldList.forEach(function (field) {
      if (field) field.disabled = isBusy;
    });
    if (label) label.textContent = text || defaultLabel;
  }

  function markDone() {
    button.classList.add("is-done");
    button.classList.remove("is-loading");
    button.disabled = true;
    busy = false;
    fieldList.forEach(function (field) {
      if (field) field.disabled = true;
    });
    if (label) label.textContent = "Checked in ✓";
  }

  function geoErrorMessage(error) {
    if (error && error.code === 1) {
      return "Location permission was denied. Allow location access for this site in your browser settings and try again.";
    }
    if (error && error.code === 3) {
      return "Getting your location took too long. Move to an open area and try again.";
    }
    return "Your location is unavailable right now. Move outdoors and try again.";
  }

  function submitCheckin(position, details) {
    var coords = position.coords;
    if (label) label.textContent = "Verifying your location…";

    fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": csrfToken,
        Accept: "application/json",
      },
      credentials: "same-origin",
      body: JSON.stringify({
        full_name: details.fullName,
        student_code: details.studentCode,
        phone: details.phone,
        email: details.email,
        latitude: coords.latitude,
        longitude: coords.longitude,
        accuracy: coords.accuracy,
      }),
    })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return { ok: false, error: "Unexpected response from the server." };
          })
          .then(function (data) {
            return { status: response.status, data: data };
          });
      })
      .then(function (result) {
        var data = result.data || {};
        if (data.ok) {
          var late = data.status === "Late";
          setResult(
            late ? "late" : "success",
            late ? "Checked in — late" : "You’re checked in",
            data.message || "Your attendance has been recorded.",
            "Verified " + data.distanceM + " m from the venue · ±" + data.accuracyM + " m accuracy"
          );
          markDone();
          return;
        }
        var tone = data.result === "Duplicate" ? "info" : "error";
        var title =
          data.result === "Duplicate"
            ? "Already checked in"
            : data.result === "OutOfRange"
              ? "You’re outside the class area"
              : data.result === "LowAccuracy"
                ? "Location not accurate enough"
                : data.result === "TooEarly"
                  ? "Check-in isn’t open yet"
                  : data.result === "TooLate"
                    ? "Check-in has closed"
                    : data.result === "InvalidDetails"
                      ? "Check your details"
                      : data.result === "RateLimited"
                        ? "Too many attempts"
                        : "Could not check in";
        var details = null;
        if (typeof data.distanceM === "number" && data.result !== "Duplicate") {
          details = "Your distance from the venue: " + data.distanceM + " m";
        }
        setResult(tone, title, data.error || "Please try again.", details);
        if (data.result === "Duplicate") {
          markDone();
        } else {
          setBusy(false, "Try again");
        }
      })
      .catch(function () {
        setResult("error", "Connection problem", "We couldn’t reach the server. Check your internet connection and try again.");
        setBusy(false, "Try again");
      });
  }

  button.addEventListener("click", function () {
    if (busy) return;

    var details = {
      fullName: fields.fullName.value.trim(),
      studentCode: fields.studentCode.value.trim(),
      phone: fields.phone ? fields.phone.value.trim() : "",
      email: fields.email ? fields.email.value.trim() : "",
    };

    if (!details.fullName || !details.studentCode) {
      setResult("info", "Add your details", "Enter your full name and student ID before checking in.");
      (details.fullName ? fields.studentCode : fields.fullName).focus();
      return;
    }
    if (!navigator.geolocation) {
      setResult("error", "Location not supported", "This browser can’t share your location. Try opening the link in Chrome or Safari.");
      return;
    }
    if (!window.isSecureContext) {
      setResult("error", "Secure connection required", "Ask your teacher for the https:// check-in link.");
      return;
    }

    result.hidden = true;
    setBusy(true, "Getting your location…");
    navigator.geolocation.getCurrentPosition(
      function (position) {
        submitCheckin(position, details);
      },
      function (error) {
        setResult("error", "Location unavailable", geoErrorMessage(error));
        setBusy(false, "Try again");
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  });
})();
