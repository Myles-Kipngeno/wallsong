// Wallsong website: small helpers shared by every page.
(function () {
  var root = document.documentElement;
  var preview = root.getAttribute("data-preview") === "true";
  var FILE = "/Wallsong-Setup.exe";
  var still = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // The bar at the top turns to glass once the page scrolls.
  var nav = document.querySelector(".nav");
  if (nav) {
    var onScroll = function () { nav.classList.toggle("is-scrolled", window.scrollY > 8); };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  // Phones can't run Wallsong: they see "send it to my WhatsApp" instead of Download.
  var ua = navigator.userAgent || "";
  var phone = (navigator.userAgentData && navigator.userAgentData.mobile) || /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  if (phone) root.classList.add("is-phone");
  var home = location.origin + "/";
  document.querySelectorAll(".js-send-self").forEach(function (a) {
    a.href = "https://wa.me/?text=" + encodeURIComponent("Wallsong, to download on my PC: " + home);
  });
  document.querySelectorAll(".js-copy-link").forEach(function (b) {
    b.addEventListener("click", function () {
      if (!navigator.clipboard) return;
      navigator.clipboard.writeText(home).then(function () {
        var was = b.textContent;
        b.textContent = "Link copied";
        setTimeout(function () { b.textContent = was; }, 1800);
      }, function () {});
    });
  });

  // Footer year.
  document.querySelectorAll(".js-year").forEach(function (el) { el.textContent = String(new Date().getFullYear()); });

  // Videos of the app: play only while on screen, and not at all for people
  // who asked their PC for less motion (they get the still picture and a play button).
  var play = function (v) { var p = v.play(); if (p && p.catch) p.catch(function () {}); };
  var seen = new Map();
  var watch = "IntersectionObserver" in window ? new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      seen.set(e.target, e.isIntersecting);
      if (still) return;
      if (e.isIntersecting) play(e.target); else e.target.pause();
    });
  }, { threshold: 0.25 }) : null;
  document.querySelectorAll("video.js-auto, video.js-gallery").forEach(function (v) {
    if (still) { v.removeAttribute("autoplay"); v.pause(); v.controls = true; }
    if (watch) watch.observe(v);
  });

  // Styles: the four tabs switch the big video; it moves on by itself until a tab is picked.
  var gallery = document.querySelector("[data-gallery]");
  if (gallery) {
    var video = gallery.querySelector("video");
    var tabs = Array.prototype.slice.call(gallery.querySelectorAll(".tab"));
    var current = 0;
    var auto = true;
    var show = function (k) {
      current = k;
      tabs.forEach(function (t, j) {
        t.setAttribute("aria-selected", j === k ? "true" : "false");
        t.querySelector(".run i").style.width = "0%";
      });
      video.poster = tabs[k].getAttribute("data-poster");
      video.src = tabs[k].getAttribute("data-video");
      if (!still && seen.get(video) !== false) play(video);
    };
    tabs.forEach(function (t, k) {
      t.addEventListener("click", function () {
        auto = false;
        show(k);
        if (still) play(video);
      });
    });
    video.addEventListener("timeupdate", function () {
      if (!video.duration) return;
      tabs[current].querySelector(".run i").style.width = (100 * video.currentTime / video.duration).toFixed(1) + "%";
    });
    video.addEventListener("ended", function () {
      if (auto) show((current + 1) % tabs.length);
      else { video.currentTime = 0; play(video); }
    });
  }

  // Download page: start the download by itself, then point at the next step.
  var thanks = document.querySelector("[data-download-page]");
  if (!thanks) return;
  var start = function () {
    var step = document.getElementById("step-open");
    if (step) step.classList.add("is-now");
    if (!preview) window.location.href = FILE;
  };
  document.querySelectorAll(".js-download-again").forEach(function (a) {
    a.addEventListener("click", function (e) {
      e.preventDefault();
      start();
    });
  });
  if (!phone) setTimeout(start, 700);
})();
