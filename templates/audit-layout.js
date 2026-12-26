/**
 * What web_audit measures in the audited page. src/web-audit.ts runs this text in it, in a world of its own, once for each
 * screen size: it returns only counts and small samples.
 */
function auditLayout() {
    const width = document.documentElement.clientWidth;
    const pageWidth = document.documentElement.scrollWidth;
    /** @type {Map<string, { total: number, examples: string[] }>} */
    const groups = new Map();
    /** @param {string} group @param {string} detail */
    function finding(group, detail) {
        const current = groups.get(group) || { total: 0, examples: [] };
        current.total++;
        if (current.examples.length < 5) current.examples.push(detail.slice(0, 150));
        groups.set(group, current);
    }
    /** @param {Element} el */
    function label(el) {
        return el.localName + (el.id ? "#" + el.id : el.classList.length ? "." + el.classList[0] : "");
    }
    /** @param {string} value */
    function color(value) {
        const numbers = /^rgba?\(/.test(value) ? value.match(/[\d.]+/g) : null;
        if (!numbers) return null;
        const [r, g, b, a = 1] = numbers.map(Number);
        return { rgb: [r, g, b], a };
    }
    /** @param {number[]} rgb */
    function luminance(rgb) {
        const linear = rgb.map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    }
    /** Restrict contrast estimates to visible text on solid backgrounds. @param {Element} el */
    function background(el) {
        /** @type {number[] | undefined} */
        let result;
        for (let /** @type {Element | null} */ node = el; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.opacity !== "1" || style.filter !== "none" || style.mixBlendMode !== "normal") return null;
            if (result) continue;
            const c = color(style.backgroundColor);
            if (!c || style.backgroundImage !== "none" || (c.a > 0 && c.a < 1)) return null;
            if (c.a === 1) result = c.rgb;
        }
        return result || (getComputedStyle(document.documentElement).colorScheme.includes("dark") ? null : [255, 255, 255]);
    }

    let tested = 0, skipped = 0;
    const elements = document.querySelectorAll("body *");
    for (const el of elements) {
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        if (pageWidth > width && (rect.right > width + 1 || rect.left < -1)) {
            let clipped = false;
            for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
                if (getComputedStyle(node).overflowX !== "visible") { clipped = true; break; }
            }
            if (!clipped) finding("Overflow", label(el) + " (" + Math.round(rect.left) + ".." + Math.round(rect.right) + "px)");
        }
        if (el.matches('dialog[open], [role="dialog"], [role="alertdialog"]')) {
            finding("Dialog focus", label(el) + (el.contains(document.activeElement) ? " inside" : " outside"));
        }
        if (el.closest(':disabled, [aria-disabled="true"]') ||
            !Array.from(el.childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim())) continue;
        const style = getComputedStyle(el), fg = color(style.color), bg = background(el);
        if (!fg || !bg) { skipped++; continue; }
        const foreground = luminance(fg.rgb.map((v, i) => v * fg.a + bg[i] * (1 - fg.a)));
        const back = luminance(bg);
        const ratio = (Math.max(foreground, back) + 0.05) / (Math.min(foreground, back) + 0.05);
        const size = parseFloat(style.fontSize);
        const minimum = size >= 24 || (size >= 14 * 96 / 72 && parseInt(style.fontWeight) >= 700) ? 3 : 4.5;
        tested++;
        if (ratio < minimum) finding("Low contrast", label(el) + " " + ratio.toFixed(2) + ":1 (requires " + minimum + ":1)");
    }
    const lines = ["Viewport " + width + "px, document " + pageWidth + "px",
        "Solid-background text contrast: " + tested + " checked, " + skipped + " indeterminate"];
    for (const name of ["Overflow", "Low contrast", "Dialog focus"]) {
        const group = groups.get(name);
        lines.push(name + ": " + (group ? group.total + " | " + group.examples.join("; ") : "0"));
    }
    return lines.join("\n");
}
