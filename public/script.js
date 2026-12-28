// MOBILE MENU

document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-nav]").forEach(button => {
        button.addEventListener("click", () => {
            window.location.assign(button.dataset.nav);
        });
    });

    const openButton = document.getElementById("mobileMenuBtn");
    const closeButton = document.getElementById("closeMenuBtn");
    const mobileMenu = document.getElementById("mobileMenu");

    if (!openButton || !closeButton || !mobileMenu) {
        return;
    }

    const closeMenu = () => {
        mobileMenu.classList.remove("active");
        document.body.style.overflow = "";
        openButton.setAttribute("aria-expanded", "false");
    };

    openButton.addEventListener("click", () => {
        mobileMenu.classList.add("active");
        document.body.style.overflow = "hidden";
        openButton.setAttribute("aria-expanded", "true");
    });

    closeButton.addEventListener("click", closeMenu);

    mobileMenu.querySelectorAll(".mobile-nav a").forEach(link => {
        link.addEventListener("click", closeMenu);
    });

    document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            closeMenu();
        }
    });
});
