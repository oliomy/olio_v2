(() => {
    "use strict";

    document.querySelectorAll(".sponsored-avatar img").forEach(image => {
        image.addEventListener("error", () => {
            const fallback = document.createElement("span");
            fallback.className = "sponsored-avatar-fallback";
            fallback.textContent = image.dataset.fallback || "A";
            image.replaceWith(fallback);
        }, { once: true });
    });

    const ad = document.querySelector("[data-sponsored-ad]");
    const toast = document.getElementById("sponsoredAdToast");
    if (!ad) return;

    ad.addEventListener("click", event => {
        // Keep the anchor's normal target=_blank navigation immediate.
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (ad.getAttribute("aria-busy") === "true") return;

        let destination;
        try {
            destination = new URL(ad.href);
            if (!["http:", "https:"].includes(destination.protocol)) return;
        } catch {
            return;
        }

        ad.setAttribute("aria-busy", "true");
        if (toast) {
            toast.textContent = "Ad opened. Recording click with OLIO…";
            toast.hidden = false;
        }

        fetch("/api/ad-click", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            keepalive: true,
            body: JSON.stringify({
                ad_name: ad.dataset.adName,
                service_name: ad.dataset.adService,
                source_page: ad.dataset.adContext || window.location.href,
                destination_url: destination.href
            })
        }).then(async response => {
            if (!response.ok) throw new Error("The click notice could not be queued.");
            if (toast) toast.textContent = "Ad opened. Click notice queued for OLIO.";
        }).catch(() => {
            if (toast) toast.textContent = "Ad opened. Click notice could not reach OLIO.";
        }).finally(() => {
            ad.removeAttribute("aria-busy");
            window.setTimeout(() => { if (toast) toast.hidden = true; }, 5000);
        });
    });
})();
