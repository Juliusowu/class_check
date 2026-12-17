/* Progressive enhancements for the admin attendance pages. */
(function () {
  "use strict";

  // Auto-dismiss flash toasts.
  document.querySelectorAll("[data-toast]").forEach(function (toast) {
    var close = function () {
      toast.classList.add("is-leaving");
      window.setTimeout(function () {
        toast.remove();
      }, 220);
    };
    var button = toast.querySelector("[data-dismiss-toast]");
    if (button) button.addEventListener("click", close);
    window.setTimeout(close, 7000);
  });

  // Confirm destructive actions.
  document.querySelectorAll("form[data-confirm]").forEach(function (form) {
    form.addEventListener("submit", function (event) {
      if (!window.confirm(form.getAttribute("data-confirm"))) {
        event.preventDefault();
      }
    });
  });

  // Copy text to the clipboard.
  document.querySelectorAll("[data-copy]").forEach(function (button) {
    button.addEventListener("click", function () {
      var text = button.getAttribute("data-copy");
      var label = button.querySelector("[data-copy-label]") || button;
      var original = label.textContent;
      var done = function () {
        label.textContent = "Copied!";
        button.classList.add("is-copied");
        window.setTimeout(function () {
          label.textContent = original;
          button.classList.remove("is-copied");
        }, 2200);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {
          window.prompt("Copy this link:", text);
        });
      } else {
        window.prompt("Copy this link:", text);
      }
    });
  });

  // Fill venue coordinates from the current device location.
  document.querySelectorAll("[data-geolocate]").forEach(function (button) {
    button.addEventListener("click", function () {
      if (!navigator.geolocation) {
        window.alert("This browser does not support location access.");
        return;
      }
      var form = button.closest("form");
      var latInput = form ? form.querySelector("[data-lat-input]") : null;
      var lngInput = form ? form.querySelector("[data-lng-input]") : null;
      var original = button.textContent;
      button.disabled = true;
      button.textContent = "Locating…";
      navigator.geolocation.getCurrentPosition(
        function (position) {
          if (latInput) latInput.value = position.coords.latitude.toFixed(6);
          if (lngInput) lngInput.value = position.coords.longitude.toFixed(6);
          button.disabled = false;
          button.textContent = "Location captured ✓";
          window.setTimeout(function () {
            button.textContent = original;
          }, 2500);
        },
        function (error) {
          button.disabled = false;
          button.textContent = original;
          var message =
            error.code === error.PERMISSION_DENIED
              ? "Location permission was denied. Allow it in your browser settings, or enter coordinates manually."
              : "Could not get your location. Move outdoors and try again, or enter coordinates manually.";
          window.alert(message);
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
      );
    });
  });

  // Buttons that reveal a <details> panel and scroll to it.
  document.querySelectorAll("[data-toggle-disclosure]").forEach(function (link) {
    link.addEventListener("click", function (event) {
      var target = document.getElementById(link.getAttribute("data-toggle-disclosure"));
      if (!target) return;
      event.preventDefault();
      target.open = true;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
      var firstInput = target.querySelector("input:not([type=hidden]), select");
      if (firstInput) firstInput.focus({ preventScroll: true });
    });
  });

  // Set progress bar widths without inline styles in the template.
  document.querySelectorAll("[data-progress]").forEach(function (bar) {
    var value = Number(bar.getAttribute("data-progress"));
    if (!Number.isFinite(value)) value = 0;
    bar.style.width = Math.max(0, Math.min(100, value)) + "%";
  });
})();
