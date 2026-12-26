/**
 * What the setup page of `nreki init` and `nreki key` does in the browser. src/init/setup-ui.ts writes this text in the page
 * and calls it with what the page needs.
 *
 * @param {import("../src/init/setup-ui.js").SetupPage} page
 */
function startSetupPage(page) {
    /**
     * An element of the page, of the kind that it has there.
     * @template {HTMLElement} T @param {string} id @param {new () => T} kind @returns {T}
     */
    const byId = (id, kind) => {
        const found = document.getElementById(id);
        if (!(found instanceof kind)) throw new Error("The page has no #" + id);
        return found;
    };
    const input = byId("keyInput", HTMLInputElement);
    const toggleBtn = byId("toggleBtn", HTMLButtonElement);
    const saveBtn = byId("saveBtn", HTMLButtonElement);
    const localBtn = byId("localBtn", HTMLButtonElement);
    const statusBox = byId("statusBox", HTMLElement);

    if (page.initialError) statusBox.textContent = page.initialError;

    fetch("/api/opened", {
        method: "POST",
        headers: { "x-nreki-token": page.token },
    }).catch(() => {});

    toggleBtn.addEventListener("click", () => {
        const hidden = input.type === "password";
        input.type = hidden ? "text" : "password";
        toggleBtn.textContent = hidden ? page.hideText : page.showText;
        input.focus();
    });

    /** @param {boolean} busy @param {string} infoText */
    function setBusy(busy, infoText) {
        saveBtn.disabled = busy;
        localBtn.disabled = busy;
        toggleBtn.disabled = busy;
        input.disabled = busy;
        statusBox.className = busy ? "status info" : "status";
        statusBox.textContent = infoText;
    }

    /** @param {{ action: "key", key: string } | { action: "use-saved" | "local" }} choice */
    async function submitChoice(choice) {
        setBusy(true, choice.action === "key" ? page.checkingText : "");
        try {
            const res = await fetch("/api/submit", {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-nreki-token": page.token },
                body: JSON.stringify(choice),
            });
            const answer = await res.json();
            const data = typeof answer === "object" && answer !== null && !Array.isArray(answer) ? answer : { ok: false };
            if (!data.ok) {
                setBusy(false, typeof data.error === "string" && data.error ? data.error : "Error");
                input.focus();
                return;
            }
            input.value = "";
            byId("formView", HTMLElement).hidden = true;
            byId("doneBody", HTMLElement).textContent = typeof data.message === "string" && data.message ? data.message : page.doneBody;
            byId("doneView", HTMLElement).hidden = false;
            byId("doneTitle", HTMLElement).focus();
            setTimeout(() => { try { window.close(); } catch {} }, 1200);
        } catch (err) {
            setBusy(false, String(err));
        }
    }

    saveBtn.addEventListener("click", () => {
        const key = input.value.trim();
        if (key) {
            submitChoice({ action: "key", key });
        } else if (page.hasSavedKey) {
            submitChoice({ action: "use-saved" });
        } else {
            statusBox.className = "status";
            statusBox.textContent = page.emptyField;
            input.focus();
        }
    });

    localBtn.addEventListener("click", () => {
        submitChoice({ action: "local" });
    });

    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); saveBtn.click(); }
    });
}
