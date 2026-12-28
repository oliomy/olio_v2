(() => {
    "use strict";

    const modal = document.getElementById("promoteModal");
    const form = document.getElementById("promotionForm");
    const submitButton = document.getElementById("promotionSubmit");
    const errorBox = document.getElementById("promotionError");
    const successPanel = document.getElementById("promotionSuccess");
    const typeField = document.getElementById("promotionType");
    const subjectField = document.getElementById("promotionSubject");
    const modalTitle = document.getElementById("modalTitle");
    const modalDescription = document.getElementById("modalDescription");
    const modalIcon = document.getElementById("modalTypeIcon");
    const titleLabel = document.getElementById("promotionTitleLabel");
    const urlLabel = document.getElementById("promotionUrlLabel");
    const urlInput = form?.elements.namedItem("work_link");
    if (!modal || !form || !submitButton || !errorBox || !successPanel) return;

    const copy = {
        service: {
            title: "Promote your service",
            icon: "fa-user-astronaut",
            description: "Tell us about your freelance work or service. We’ll review your details before featuring it.",
            field: "Service or portfolio headline",
            link: "Link to your service",
            placeholder: "https://your-portfolio.com",
            subject: "New OLIO developer service promotion"
        },
        repository: {
            title: "Promote your repository",
            icon: "fa-code-branch",
            description: "Share what your repository does and why developers might find it useful.",
            field: "Repository name",
            link: "GitHub repository URL",
            placeholder: "https://github.com/owner/repository",
            subject: "New OLIO GitHub repository promotion"
        }
    };

    let lastTrigger = null;

    function openModal(type, trigger) {
        const selection = copy[type] || copy.service;
        lastTrigger = trigger;
        typeField.value = type in copy ? type : "service";
        modalTitle.textContent = selection.title;
        modalDescription.textContent = selection.description;
        titleLabel.textContent = selection.field;
        urlLabel.textContent = selection.link;
        urlInput.placeholder = selection.placeholder;
        subjectField.value = selection.subject;
        modalIcon.innerHTML = `<i class="fa-solid ${selection.icon}" aria-hidden="true"></i>`;
        modal.dataset.type = typeField.value;
        form.reset();
        typeField.value = type in copy ? type : "service";
        subjectField.value = selection.subject;
        errorBox.hidden = true;
        successPanel.hidden = true;
        form.hidden = false;
        modal.hidden = false;
        document.body.classList.add("promotion-modal-open");
        modal.querySelector("input[name='name']")?.focus({ preventScroll: true });
    }

    function closeModal() {
        modal.hidden = true;
        document.body.classList.remove("promotion-modal-open");
        lastTrigger?.focus({ preventScroll: true });
    }

    document.querySelectorAll("[data-promotion-type]").forEach(button => {
        button.addEventListener("click", () => openModal(button.dataset.promotionType, button));
    });
    modal.querySelectorAll("[data-close-modal]").forEach(button => button.addEventListener("click", closeModal));
    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && !modal.hidden) closeModal();
    });

    form.addEventListener("submit", async event => {
        event.preventDefault();
        if (!form.reportValidity()) return;

        errorBox.hidden = true;
        submitButton.disabled = true;
        submitButton.innerHTML = '<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> Sending request…';
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 30000);
        try {
            const formData = new FormData(form);
            const payload = Object.fromEntries(formData.entries());
            const response = await fetch("/api/promotion-request", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "application/json"
                },
                signal: controller.signal,
                body: JSON.stringify(payload)
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || result.success !== true) {
                throw new Error(result.error || "The request could not be sent. Please try again.");
            }
            form.hidden = true;
            successPanel.hidden = false;
            successPanel.querySelector("h3").focus?.({ preventScroll: true });
        } catch (error) {
            errorBox.textContent = error.name === "AbortError"
                ? "Email delivery took too long. Please try again."
                : (error.message || "Could not send your request. Check your connection and try again.");
            errorBox.hidden = false;
        } finally {
            window.clearTimeout(timeout);
            submitButton.disabled = false;
            submitButton.innerHTML = 'Send promotion request <i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';
        }
    });
})();
