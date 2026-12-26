/*
matlabx - MATLAB utilities for app building, image display, and analysis.
Copyright (C) 2026 William Dean

This program is free software; you can redistribute it and/or modify it
under the terms of the GNU General Public License as published by the Free
Software Foundation; either version 2 of the License, or (at your option)
any later version.

This program is distributed in the hope that it will be useful, but WITHOUT
ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
details.

You should have received a copy of the GNU General Public License along
with this program. If not, see <https://www.gnu.org/licenses/>.
*/

/**
 * Mount an image viewport with browser-local navigation and overlays.
 * Plane and pixel callbacks request MATLAB data; the app returns frames via
 * showImage and replies via showPixel. Callbacks are optional for static
 * images. onAction receives properties, metadata, color, lut, activate,
 * decorationChanged, and maskChanged. Plane requests include {composite} as their second
 * argument. options.onViewChange receives a normalized view and {live}.
 * options.onBoundaryStateChange receives registered boundary IDs.
 * options.imageRendering selects "auto", "pixelated", or "smooth".
 * options.pixelatedZoomThreshold sets the auto threshold in physical pixels per source pixel.
 * options.liveZoomMaxSide and options.liveContrastMaxSide cap the respective preview rasters.
 * options.formatPixelValue and options.formatColorbarValue customize numeric labels.
 * options.contextActions supplies additional actions for the image menu.
 */
function createImageViewport(parent, onPlaneChange = () => {}, onPixel = () => {},
    onAction = () => {}, options = {}) {
    let liveZoomMaxSide = validatePreviewCap(options.liveZoomMaxSide);
    let liveContrastMaxSide = validatePreviewCap(options.liveContrastMaxSide);
    const listeners = new AbortController();
    const { signal } = listeners;
    const listen = (target,name,handler,options) => target.addEventListener(name,handler,{ ...options,signal });
    const root = document.createElement("div");
    root.className = "image-viewport";
    root.innerHTML = `
        <div class="image-viewport-toolbar" role="group" aria-label="Image navigation">
            <div data-group="view"></div>
            <button data-action="pan" class="viewport-icon-button" title="Pan" aria-label="Pan" aria-pressed="false"><span aria-hidden="true" data-icon="toolbar-pan"></span></button>
            <div data-group="selection"></div>
            <div data-group="drawing"></div>
            <div data-group="decorations"></div>
            <button type="button" data-action="mask" class="viewport-icon-button" aria-label="Mask" aria-pressed="false" disabled><span data-icon="toolbar-mask" aria-hidden="true"></span></button>
        </div>
        <output class="image-viewport-top-info" hidden></output>
        <div class="image-viewport-body">
            <div class="image-viewport-scroll" aria-label="Image viewport" tabindex="0">
                <div class="image-viewport-stage">
                    <img class="image-viewport-picture" alt="" draggable="false" hidden>
                    <svg class="image-viewport-rois" aria-label="Image overlays"></svg>
                </div>
            </div>
            <p class="image-viewport-message" role="status"></p>
            <div class="image-viewport-overlays" hidden>
                <div class="image-viewport-map" aria-hidden="true">
                    <div class="image-viewport-bounds"><div class="image-viewport-visible"></div></div>
                </div>
                <div class="image-viewport-colorbar" aria-label="Intensity colorbar" hidden>
                    <div class="image-viewport-labels"><span></span><span></span></div>
                    <div class="image-viewport-gradient"></div>
                </div>
                <div class="image-scale-bar" hidden aria-label="Physical scale">
                    <span></span><div></div>
                </div>
            </div>
        </div>
        <output class="image-viewport-bottom-info" hidden></output>
        <div class="image-context-menu menu-popup" role="menu" aria-label="Image actions" hidden></div>`;
    parent.append(root);
    const find = selector => root.querySelector(selector);
    const scroll = find(".image-viewport-scroll");
    const body = find(".image-viewport-body");
    const toolbar = find(".image-viewport-toolbar");
    const drawingLayer = find(".image-viewport-rois");
    // App-owned layers share the image viewBox beneath the editable ROI layer.
    const layers = new Map();
    let image = find("img");
    // The active surface owns viewport geometry for both PNG and scalar input.
    let surface = image;
    let scalarPlane;
    let canvasFrame;
    let renderedPlanes;
    let renderRequest;
    let zoomPreview;
    let contrastPreview;
    let visiblePreview;
    let linkedZoomLive = false;
    let contrastLive = false;
    let contrastDirty = false;
    let fullPaintPending = false;
    let sourceRevision = 0;
    const message = find(".image-viewport-message");
    const overlays = find(".image-viewport-overlays");
    const bounds = find(".image-viewport-bounds");
    const visible = find(".image-viewport-visible");
    const colorbar = find(".image-viewport-colorbar");
    const topInfo = find(".image-viewport-top-info");
    const bottomInfo = find(".image-viewport-bottom-info");
    const map = find(".image-viewport-map");
    const scaleBar = find(".image-scale-bar");
    const panButton = find('[data-action="pan"]');
    let activeTool = "select";
    const selectTools = [["marquee","Marquee","toolbar-marquee"],["lasso","Lasso","toolbar-lasso"]];
    const drawTools = [["line","Line","toolbar-line"],["rect","Rectangle","toolbar-rectangle"],["circle","Circle","toolbar-circle"],
        ["polygon","Polygon","toolbar-polygon"],["point","Point","toolbar-point"],["square","Square","toolbar-square"]];
    const contextMenu = find(".image-context-menu");
    // Keep the flyout beside its parent popup so it can extend beyond the menu bounds.
    const contextSubmenu = document.createElement("div");
    contextSubmenu.className = "image-context-menu menu-popup";
    contextSubmenu.setAttribute("role","menu");
    contextSubmenu.hidden = true;
    contextMenu.after(contextSubmenu);
    let submenuTrigger = null;
    let closeAdjustment;
    const maskButton = find('[data-action="mask"]');
    let contextActions = options.contextActions;
    const hiddenContextActions = new Set(options.hiddenContextActions);
    let maskURL;
    let maskPNG;
    let maskRevision = 0;
    let maskEnabled = true;
    let maskToolVisible = true;

    let size = [0, 0];
    let scale = 1;
    let fit = true;
    let lockViewAspectRatio = Boolean(options.lockViewAspectRatio);
    let imageRendering = "auto";
    let pixelatedZoomThreshold = validatePixelatedZoomThreshold(options.pixelatedZoomThreshold);
    let antialiasDownsampling = Boolean(options.antialiasDownsampling);
    let resampleFractionalEnlargement = Boolean(options.resampleFractionalEnlargement);
    let downsamplingFilter = options.downsamplingFilter ?? "area";
    validateDownsamplingFilter(downsamplingFilter);
    let downsampled;
    let downsampleRequest;
    let deferResamplingDuringWheelZoom = Boolean(options.deferResamplingDuringWheelZoom);
    let wheelZoomSettleTimer;
    let downsampleDirty = true;
    let space = false;
    let pan = false;
    let drag;
    let cancelLoad = () => {};
    let cancelMaskLoad = () => {};
    let imageURL;
    let planeNavigation = false;
    let compositeAvailable = false;
    let composite = false;
    let frame = {};
    let formatPixelValue = options.formatPixelValue;
    let formatColorbarValue = options.formatColorbarValue;
    let pixel;
    let sample;
    let pendingPixel;
    let requestedPixel;
    let planePending = false;
    let roiNeedsLayout = false;
    const decorations = { colorbar: true, info: true, indicator: true, scale: false };
    let decorationStyle = {};
    let nextLookup = 0;
    let lookupTimer;
    const coordinates = [1, 1, 1];
    const counts = [1, 1, 1];
    const roi = createImageOverlays(drawingLayer,scroll,() => surface,() => pan || space,options.onBoundaryStateChange,signal,
        { separateActiveState:options.separateActiveState });
    let publishedView;
    let viewFrame;

    function getView() {
        const picture = surface.getBoundingClientRect();
        if (surface.hidden || !picture.width || !picture.height || !scroll.clientWidth || !scroll.clientHeight) return;
        const bounds = scroll.getBoundingClientRect();
        const normalized = value => Math.min(1,Math.max(0,value));
        return { fit, scale, center:[
            normalized((bounds.left + scroll.clientWidth/2 - picture.left)/picture.width),
            normalized((bounds.top + scroll.clientHeight/2 - picture.top)/picture.height)
        ] };
    }

    function publishView() {
        const state = getView();
        if (!state) return;
        const live = wheelZoomSettleTimer !== undefined || linkedZoomLive;
        const key = JSON.stringify([state,live]);
        if (key !== publishedView) {
            publishedView = key;
            options.onViewChange?.(state,{live});
        }
    }

    function setView(state, notify = false, {live = false} = {}) {
        if (!getView()) return;
        const { fit: useFit, scale: next, center } = state;
        if (!Number.isFinite(next) || next <= 0 || !center?.every(Number.isFinite) || center.length !== 2) return;
        if (live && !linkedZoomLive && liveZoomMaxSide) {
            zoomPreview = undefined;
            hideDownsample();
        }
        linkedZoomLive = Boolean(live);
        setZoom(next,Boolean(useFit));
        if (!useFit) centerView(center);
        updateIndicator();
        if (!notify) publishedView = JSON.stringify([getView(),linkedZoomLive || wheelZoomSettleTimer !== undefined]);
    }

    function setLayer(id, element) {
        layers.get(id)?.remove();
        layers.delete(id);
        if (!element) return;
        element.classList.add("image-viewport-layer");
        element.setAttribute("viewBox",`0 0 ${size[0]} ${size[1]}`);
        drawingLayer.before(element);
        layers.set(id,element);
    }

    function centerView(center) {
        const picture = surface.getBoundingClientRect();
        const bounds = scroll.getBoundingClientRect();
        scroll.scrollLeft += picture.left + center[0]*picture.width - bounds.left - scroll.clientWidth/2;
        scroll.scrollTop += picture.top + center[1]*picture.height - bounds.top - scroll.clientHeight/2;
    }

    function setLockViewAspectRatio(value) {
        const next = Boolean(value);
        if (signal.aborted || lockViewAspectRatio === next) return;
        const state = getView();
        lockViewAspectRatio = next;
        refreshSize();
        if (state && !state.fit) centerView(state.center);
        updateIndicator();
    }

    function activate() { onAction("activate"); }

    function updateMask(refresh = true) {
        const shown = Boolean(maskURL && maskEnabled);
        // Apply alpha only to the displayed image. ROI and layer geometry stay in source space.
        surface.style.maskImage = shown ? `url("${maskURL}")` : "";
        if (downsampled) downsampled.canvas.style.maskImage = surface.style.maskImage;
        if (visiblePreview) visiblePreview.style.maskImage = surface.style.maskImage;
        maskButton.hidden = !maskToolVisible;
        maskButton.disabled = !maskURL;
        maskButton.title = !maskURL ? "No mask available" : shown ? "Hide mask" : "Show mask";
        maskButton.setAttribute("aria-pressed",shown);
        if (refresh) updateIndicator();
    }

    function setMaskVisible(visible) {
        maskEnabled = Boolean(visible);
        updateMask();
    }

    function toggleMask() {
        setMaskVisible(!maskEnabled);
        onAction("maskChanged");
    }
    listen(maskButton, "click",() => {
        toggleMask();
        focusFromPointer();
    });

    function replaceMask(url, png, refresh = true) {
        const previous = maskURL;
        maskURL = url;
        maskPNG = png;
        updateMask(refresh);
        if (previous && previous !== url) URL.revokeObjectURL(previous);
    }

    async function setMask(png) {
        if (signal.aborted) return false;
        cancelMaskLoad();
        const revision = ++maskRevision;
        if (!png) {
            replaceMask(undefined);
            return true;
        }
        if (surface.hidden) throw new Error("Display an image before setting its mask.");
        const pending = prepareMask(png,size);
        cancelMaskLoad = pending.cancel;
        try {
            await pending.ready;
            if (revision !== maskRevision) return false;
            replaceMask(pending.url,png);
            return true;
        } catch (error) {
            if (revision !== maskRevision) return false;
            throw error;
        } finally {
            if (revision === maskRevision) cancelMaskLoad = () => {};
            pending.cancel();
        }
    }

    // Preload to the source geometry even when the displayed PNG is capped.
    function prepareMask(png, sourceSize) {
        const bytes = Uint8Array.from(atob(png),byte => byte.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes],{ type:"image/png" }));
        const mask = new Image();
        let released = false;
        mask.src = url;
        return {
            url, png,
            ready:mask.decode().then(() => {
                if (mask.naturalWidth !== sourceSize[0] || mask.naturalHeight !== sourceSize[1]) {
                    throw new RangeError("Mask dimensions must match the source image.");
                }
            }),
            cancel() {
                if (released) return;
                released = true;
                mask.removeAttribute("src");
                if (maskURL !== url) URL.revokeObjectURL(url);
            }
        };
    }

    for (const node of root.querySelectorAll("[data-icon]")) setHTMLIcon(node,node.dataset.icon);

    const groups = [];
    function toolGroup(node, label, tools, apply) {
        node.className = "viewport-tool-group";
        const primary = document.createElement("button");
        const toggle = document.createElement("button");
        const menu = document.createElement("div");
        primary.className = "viewport-icon-button";
        toggle.className = "viewport-menu-toggle";
        toggle.type = primary.type = "button";
        toggle.setAttribute("aria-label",label);
        toggle.setAttribute("aria-haspopup","menu");
        const chevron = document.createElement("span");
        setHTMLIcon(chevron,"toolbar-open-options");
        toggle.append(chevron);
        menu.className = "viewport-tool-menu";
        menu.setAttribute("role","menu");
        let current = tools[0];
        function paint(button, item, withLabel) {
            const icon = document.createElement("span");
            icon.setAttribute("aria-hidden","true");
            if (item[2] instanceof Node) {
                icon.dataset.icon = "";
                icon.append(item[2].cloneNode(true));
            } else setHTMLIcon(icon,item[2]);
            button.replaceChildren(icon);
            if (withLabel) button.append(item[1]);
            button.title = item[1];
            button.setAttribute("aria-label",item[1]);
        }
        function open(value) {
            menu.hidden = !value;
            toggle.setAttribute("aria-expanded",value);
            if (value) {
                // Anchor outside the scrolling strip so its overflow cannot clip the menu.
                const bounds = node.getBoundingClientRect();
                const above = bounds.bottom + menu.offsetHeight > document.documentElement.clientHeight &&
                    bounds.top >= menu.offsetHeight;
                positionPopup(menu,bounds.left,above ? bounds.top-menu.offsetHeight : bounds.bottom);
            }
        }
        function setCurrent(item) {
            if (item === current) return;
            current = item;
            paint(primary,item,false);
        }

        function use(item) {
            setCurrent(item);
            open(false);
            apply(item[0]);
            focusFromPointer();
        }
        for (const item of tools) {
            const row = document.createElement("button");
            row.type = "button";
            row.setAttribute("role","menuitem");
            row.dataset.toolOption = item[0];
            paint(row,item,true);
            row.addEventListener("click",() => use(item));
            menu.append(row);
        }
        node.append(primary,toggle,menu);
        paint(primary,current,false);
        open(false);
        toggle.addEventListener("click",() => {
            const show = menu.hidden;
            groups.forEach(group => group.close());
            open(show);
            if (show) menu.firstElementChild.focus({ preventScroll:true });
        });
        primary.addEventListener("click",() => use(current));
        menu.addEventListener("keydown",event => {
            if (event.key === "Escape") { open(false); toggle.focus(); event.preventDefault(); }
            if (!["ArrowUp","ArrowDown"].includes(event.key)) return;
            const rows = Array.from(menu.children);
            const index = rows.indexOf(document.activeElement);
            rows[(index + rows.length + (event.key === "ArrowUp" ? -1 : 1)) % rows.length].focus();
            event.preventDefault();
        });
        document.addEventListener("pointerdown",event => { if (!node.contains(event.target)) open(false); },{ signal });
        const group = {
            close: () => open(false),
            update(value, pressed) {
                const item = tools.find(entry => entry[0] === value);
                if (item) setCurrent(item);
                primary.setAttribute("aria-pressed",pressed);
            }
        };
        groups.push(group);
        return group;
    }

    const viewGroup = toolGroup(find('[data-group="view"]'),"Zoom presets",
        [["fit","Fit image","toolbar-fit-image"],["actual","Actual size","toolbar-actual-size"]],
        value => setZoom(value === "fit" ? scale : actualSizeScale(),value === "fit"));
    const selectGroup = toolGroup(find('[data-group="selection"]'),"Selection tools",selectTools,toggleTool);
    const drawGroup = toolGroup(find('[data-group="drawing"]'),"Drawing tools",drawTools,toggleTool);
    const decorationTools = [["colorbar","Colorbar","toolbar-colorbar"],["info","Pixel Info","toolbar-pixel-info"],
        ["indicator","Viewport indicator","toolbar-viewport-indicator"],["scale","Scale bar","toolbar-scale-bar"]];
    // Decorations can be enabled independently, so each gets its own toggle.
    const decorationButtons = new Map(decorationTools.map(([name,label,icon]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "viewport-icon-button";
        button.title = label;
        button.setAttribute("aria-label",label);
        button.setAttribute("aria-pressed",decorations[name]);
        if (name === "scale") button.disabled = true;
        const artwork = document.createElement("span");
        artwork.setAttribute("aria-hidden","true");
        setHTMLIcon(artwork,icon);
        button.append(artwork);
        listen(button,"click",() => toggleDecoration(name));
        return [name,button];
    }));
    find('[data-group="decorations"]').replaceWith(...decorationButtons.values());

    function setDecoration(name,value) {
        decorations[name] = value;
        decorationButtons.get(name)?.setAttribute("aria-pressed",Boolean(value));
        setColorbar(frame.colorbar);
        updateIndicator();
        if (!decorations.info) clearPixel();
        onAction("decorationChanged");
    }

    function toggleDecoration(name) {
        setDecoration(name,!decorations[name]);
    }

    function setDecorationStyle(options) {
        decorationStyle = options;
        const variables = {
            "--indicator-width": `${options.indicatorSize}px`,
            "--viewport-indicator-background": options.indicatorBackground,
            "--colorbar-width": `${options.colorbarWidth}px`,
            "--viewport-colorbar-background": options.colorbarBackground,
            "--viewport-info-background": options.infoBackground,
            "--viewport-info-color": options.infoColor,
            "--viewport-info-size": `${options.infoSize}px`,
            "--viewport-scale-color": options.scaleColor,
            "--viewport-scale-width": `${options.scaleWidth}px`
        };
        for (const [name,value] of Object.entries(variables)) root.style.setProperty(name,value);
        updateIndicator();
    }

    function calibration() {
        if (Number.isFinite(decorationStyle.pixelSize) && decorationStyle.pixelSize > 0 &&
            typeof decorationStyle.pixelUnit === "string" && decorationStyle.pixelUnit.trim()) {
            return { Value: decorationStyle.pixelSize, Unit: decorationStyle.pixelUnit };
        }
        const data = frame.calibration;
        return Number.isFinite(data?.Value) && data.Value > 0 &&
            typeof data.Unit === "string" && data.Unit.trim() ? data : undefined;
    }

    function updateScaleBar(visibleWidth) {
        const calibrationData = calibration();
        scaleBar.hidden = !decorations.scale || !calibrationData;
        if (scaleBar.hidden) return;
        const available = Math.max(0, Math.min(150, visibleWidth * 0.35));
        const maxLength = available / scale * calibrationData.Value;
        if (!maxLength) { scaleBar.hidden = true; return; }
        const power = 10 ** Math.floor(Math.log10(maxLength));
        const automatic = power * ([5,2,1].find(value => value*power <= maxLength) || 1);
        const length = decorationStyle.scaleLength > 0 ? decorationStyle.scaleLength : automatic;
        const width = length / calibrationData.Value * scale;
        scaleBar.hidden = width > visibleWidth-12;
        scaleBar.style.width = `${width}px`;
        scaleBar.firstElementChild.textContent = `${Number(length.toPrecision(5))} ${calibrationData.Unit}`;
    }

    function chooseTool(value) {
        activeTool = value;
        pan = false;
        roi.setMode(value);
        syncCursor();
    }

    function toggleTool(value) {
        chooseTool(!pan && activeTool === value ? "select" : value);
    }

    function closeSubmenu() {
        submenuTrigger?.setAttribute("aria-expanded","false");
        submenuTrigger = null;
        contextSubmenu.hidden = true;
        if (closeAdjustment) {
            const close = closeAdjustment;
            closeAdjustment = undefined;
            close();
            contextSubmenu.replaceChildren();
        }
    }

    function closeContext(restoreFocus = false) {
        const toolbarTrigger = contextMenu.hidden ? submenuTrigger : null;
        closeSubmenu();
        contextMenu.hidden = true;
        if (restoreFocus && toolbarTrigger) toolbarTrigger.focus({ preventScroll:true });
        else if (restoreFocus) focusFromPointer();
    }

    function displayContext(boundaryID = null, imagePoint = null) {
        return {
            file:frame.file, indices:[...(frame.indices ?? coordinates)], composite:Boolean(frame.composite),
            boundaryID, imagePoint
        };
    }

    function adjustmentIsOpen() {
        return !contextSubmenu.hidden && contextSubmenu.classList.contains("is-adjust-flyout");
    }

    function mountSubmenu(trigger, title, render, interactive) {
        closeSubmenu();
        submenuTrigger = trigger;
        trigger.setAttribute("aria-expanded","true");
        contextSubmenu.setAttribute("aria-label",title);
        contextSubmenu.setAttribute("role",interactive ? "dialog" : "menu");
        contextSubmenu.classList.toggle("is-adjust-flyout",interactive);
        contextSubmenu.replaceChildren(...render());
        contextSubmenu.hidden = false;
    }

    function renderAdjustment(context) {
        const { element, close } = options.onAdjustImage(context,() => closeContext(true));
        closeAdjustment = close;
        return [element];
    }

    function focusSubmenu(interactive) {
        const selector = interactive ? "[tabindex='-1'], button:not(:disabled)" : "button:not(:disabled)";
        contextSubmenu.querySelector(selector)?.focus({ preventScroll:true });
    }

    listen(scroll, "contextmenu", event => {
        event.preventDefault();
        const boundaryID = event.target.closest("[data-boundary]")?.dataset.boundary ?? null;
        activate();
        if (surface.hidden) return;
        // Describe the displayed frame and the hit target before opening the menu.
        const picture = surface.getBoundingClientRect();
        const point = picture.width && picture.height
            ? [(event.clientX-picture.left)*size[0]/picture.width,(event.clientY-picture.top)*size[1]/picture.height]
            : null;
        const context = displayContext(boundaryID,
            point && point.every((value,index) => value >= 0 && value < size[index]) ? point : null);
        const channelMode = options.getChannelDisplayMode?.(context);
        const toolCommand = section => ([id,label]) => [`${section}.${id}`,label, () => chooseTool(id), true, !pan && activeTool === id];
        const sections = [
            ["Image", []],
            ["View", [["view.fit","Fit image", () => setZoom(scale,true), true, fit],
                ["view.actual","Actual size", () => setZoom(actualSizeScale(),false), true, !fit && scale === actualSizeScale()],
                null,
                ["view.lockAspectRatio","Lock viewport aspect ratio", () => setLockViewAspectRatio(!lockViewAspectRatio), true, lockViewAspectRatio],
                ["view.pan","Pan", () => panButton.click(), true, pan],
                null,
                ["view.toolbarAboveImage","Toolbar above image", () => setToolbarPlacement("docked"), true, toolbar.parentElement !== body],
                ["view.toolbarOnImage","Toolbar on image", () => setToolbarPlacement("overlay"), true, toolbar.parentElement === body],
                ...(maskURL ? [null,["view.mask","Mask",toggleMask,true,maskEnabled]] : []),
                null,
                ...decorationTools.map(([value,label]) => [`view.${value}`,label, () => toggleDecoration(value), true, decorations[value]])],"view"],
            ["Select", [toolCommand("select")(["select","Pointer"]),null,...selectTools.map(toolCommand("select"))],"select"],
            ["Draw", drawTools.map(toolCommand("draw")),"draw"],
            ["Overlays", [["overlays.selectAll","Select all",roi.selectAll], ["overlays.deselectAll","Deselect all",roi.clearSelection],
                ["overlays.invertSelection","Invert selection",roi.invertSelection], null,
                ["overlays.deleteSelected","Delete selected",roi.deleteSelected,roi.canDeleteSelected()],
                ["overlays.deleteAll","Delete all",roi.deleteAll,roi.canDeleteAll()]],"overlays"],
            ["Channel display", [
                ...(compositeAvailable ? [["channelDisplay.composite","Composite (⌘⇧M)", () => setComposite(!composite), true, composite],null] : []),
                ["channelDisplay.color","Channel color", () => onAction("color"), true, channelMode === "color"],
                ["channelDisplay.lut","LUT", () => onAction("lut"), true, channelMode === "lut"]
            ],"channelDisplay"]
        ];
        // Resolve context-specific actions at open time, then retain this hit
        // context for the command even if focus moves before it runs.
        const contributions = typeof contextActions === "function" ? contextActions(context) : contextActions;
        for (const { id,label,run,section = "Actions",enabled = true,visible = true,separator = false } of contributions ?? []) {
            if (!visible) continue;
            // Keep contributions targeting the previous built-in group names in their corresponding flyouts.
            const titleForSection = { Selection:"Select", Drawing:"Draw", Decorations:"View" };
            const target = Object.hasOwn(titleForSection,section) ? titleForSection[section] : section;
            let group = sections.find(([title,,groupID]) => title === target || groupID === target);
            if (!group) {
                group = [target,[]];
                sections.push(group);
            }
            group[1].push(separator ? null : [id,label,() => run(context),enabled]);
        }
        closeSubmenu();
        // Keep image information directly accessible at the bottom of the menu.
        const [,imageActions] = sections[0];
        const command = action => {
            if (!action) return contextMenuSeparator();
            const [id,label,run,enabled = true,checked] = action;
            const button = document.createElement("button");
            button.type = "button";
            button.setAttribute("role",checked === undefined ? "menuitem" : "menuitemcheckbox");
            if (checked !== undefined) button.setAttribute("aria-checked",checked);
            button.disabled = !enabled;
            if (id) button.dataset.menuId = id;
            button.textContent = label;
            button.addEventListener("click", () => { closeContext(true); run(); });
            return button;
        };
        function submenuButton(title,id,render,interactive = false) {
            const button = document.createElement("button");
            button.type = "button";
            button.setAttribute("role","menuitem");
            button.setAttribute("aria-haspopup",interactive ? "dialog" : "menu");
            button.setAttribute("aria-expanded","false");
            if (id) button.dataset.menuId = id;
            button.textContent = title;
            const show = focus => {
                if (submenuTrigger !== button) {
                    mountSubmenu(button,title,render,interactive);
                    // Overlap the parent border so the pointer can cross without a gap.
                    const bounds = contextMenu.getBoundingClientRect();
                    const right = bounds.right - 1;
                    const x = right + contextSubmenu.offsetWidth <= document.documentElement.clientWidth
                        ? right : bounds.left - contextSubmenu.offsetWidth + 1;
                    positionPopup(contextSubmenu,x,button.getBoundingClientRect().top);
                }
                if (focus) focusSubmenu(interactive);
            };
            button.addEventListener("pointerenter", event => {
                if (event.pointerType !== "touch") show(false);
            });
            button.addEventListener("click", () => show(true));
            button.addEventListener("keydown", event => {
                if (event.key !== "ArrowRight") return;
                event.preventDefault();
                show(true);
            });
            return button;
        }

        const branches = sections.slice(1).flatMap(([title,entries,id]) => {
            if (hiddenContextActions.has(id)) return [];
            const actions = visibleContextMenuEntries(entries,hiddenContextActions);
            return actions.length ? [submenuButton(title,id,() => actions.map(command))] : [];
        });
        if (options.onAdjustImage && !hiddenContextActions.has("adjustImage")) {
            branches.push(submenuButton("Adjust image","adjustImage",() => renderAdjustment(context),true));
        }
        const outputActions = visibleContextMenuEntries(output.menuActions,hiddenContextActions);
        const direct = visibleContextMenuEntries([
            ...imageActions,
            ...(outputActions.length ? [null,...outputActions,null] : []),
            ["properties","Properties", () => onAction("properties")],
            ["metadata","Metadata", () => onAction("metadata")]
        ],hiddenContextActions,branches.length > 0).map(command);
        for (const row of direct) {
            row.addEventListener("pointerenter", event => {
                if (event.pointerType !== "touch") closeSubmenu();
            });
        }
        if (!branches.length && !direct.length) { closeContext(); return; }
        contextMenu.replaceChildren(...branches,...direct);
        const rect = scroll.getBoundingClientRect();
        contextMenu.hidden = false;
        positionPopup(contextMenu,event.clientX || rect.left + 12,event.clientY || rect.top + 12);
        contextMenu.querySelector("button:not(:disabled)")?.focus();
    });

    // Keep arrow navigation in the focused popup and return to the trigger on Left or Escape.
    for (const popup of [contextMenu,contextSubmenu]) {
        listen(popup, "keydown", event => {
            if (event.defaultPrevented) return;
            const inSubmenu = popup === contextSubmenu;
            const interactive = inSubmenu && contextSubmenu.classList.contains("is-adjust-flyout");
            if (interactive && event.key !== "Escape") return;
            if (inSubmenu && ["ArrowLeft","Escape"].includes(event.key)) {
                const trigger = submenuTrigger;
                closeSubmenu();
                trigger?.focus();
            } else if (event.key === "Escape") {
                closeContext(true);
            } else if (["ArrowUp","ArrowDown","Home","End"].includes(event.key)) {
                const buttons = Array.from(popup.querySelectorAll("button:not(:disabled)"));
                const index = buttons.indexOf(document.activeElement);
                const next = event.key === "Home" ? buttons[0] : event.key === "End" ? buttons.at(-1)
                    : buttons[(index + buttons.length + (event.key === "ArrowUp" ? -1 : 1)) % buttons.length];
                if (!inSubmenu) closeSubmenu();
                next?.focus();
            } else return;
            event.preventDefault();
            event.stopPropagation();
        });
    }
    function dismissContext(event) {
        if (contextMenu.hidden && contextSubmenu.hidden) return;
        // Keep the adjustment session open during pointer and keyboard navigation.
        if (event.type === "focusin" && adjustmentIsOpen()) return;
        if (!contextMenu.contains(event.target) && !contextSubmenu.contains(event.target) &&
            !submenuTrigger?.contains(event.target)) closeContext();
    }
    document.addEventListener("pointerdown",dismissContext,{ signal });
    document.addEventListener("focusin",dismissContext,{ signal });

    // Move the existing toolbar so its controls and listeners survive a placement change.
    function setToolbarPlacement(placement) {
        if (placement === "overlay") {
            body.append(toolbar);
        } else {
            // Floating offsets would still shift the toolbar in its grid row.
            toolbar.style.removeProperty("top");
            toolbar.style.removeProperty("left");
            root.prepend(toolbar);
        }
        toolbarStrip.setOverlay(placement === "overlay");
        if (surface.hidden) updateIndicator();
        else refreshSize();
    }

    function updateIndicator() {
        if (signal.aborted) return;
        const floatingToolbar = toolbar.parentElement === body;
        toolbar.hidden = floatingToolbar && surface.hidden;
        output.setVisible(!surface.hidden);
        if (adjustButton) adjustButton.disabled = surface.hidden;
        decorationButtons.get("scale").disabled = surface.hidden || !calibration();
        toolbarStrip.refresh();
        overlays.hidden = surface.hidden;
        topInfo.hidden = surface.hidden;
        bottomInfo.hidden = surface.hidden || !decorations.info;
        // Compare against the pane's fit scale before scrollbars reduce its visible area.
        const fitScale = Math.min(body.clientWidth / size[0], body.clientHeight / size[1]);
        map.hidden = !decorations.indicator || fit || scale <= fitScale;
        if (overlays.hidden) {
            publishedView = undefined;
            return;
        }
        if (options.onViewChange && viewFrame === undefined) {
            viewFrame = requestAnimationFrame(() => {
                viewFrame = undefined;
                publishView();
            });
        }
        const picture = surface.getBoundingClientRect();
        const view = scroll.getBoundingClientRect();
        if (!picture.width || !picture.height) return;
        alignDownsample(picture);

        // Anchor overlays to the intersection of the displayed image and the viewport.
        const left = Math.max(view.left, picture.left);
        const top = Math.max(view.top, picture.top);
        const right = Math.min(picture.right, lockViewAspectRatio ? view.right : view.left + scroll.clientWidth);
        const bottom = Math.min(picture.bottom, lockViewAspectRatio ? view.bottom : view.top + scroll.clientHeight);
        const bodyBounds = body.getBoundingClientRect();
        if (floatingToolbar) {
            toolbar.style.top = `${top - bodyBounds.top + 4}px`;
            const desiredLeft = right - bodyBounds.left - toolbar.offsetWidth - 4;
            toolbar.style.left = `${Math.max(0,desiredLeft)}px`;
        }
        overlays.style.setProperty("--image-toolbar-height", floatingToolbar ? `${toolbar.offsetHeight}px` : "0px");
        Object.assign(overlays.style, {
            left: `${left - bodyBounds.left}px`, top: `${top - bodyBounds.top}px`,
            width: `${Math.max(0,right - left)}px`, height: `${Math.max(0,bottom - top)}px`
        });
        const x = (left - picture.left) / picture.width;
        const y = (top - picture.top) / picture.height;
        const w = Math.max(0,right - left) / picture.width;
        const h = Math.max(0,bottom - top) / picture.height;
        const mapWidth = decorationStyle.indicatorSize || 66;
        const miniature = Math.min((mapWidth - 10) / size[0], (mapWidth - 24) / size[1]);
        updateScaleBar(right-left);
        bounds.style.width = `${size[0] * miniature}px`;
        bounds.style.height = `${size[1] * miniature}px`;
        Object.assign(visible.style, {
            left: `${100 * x}%`, top: `${100 * y}%`,
            width: `${100 * w}%`, height: `${100 * h}%`
        });
    }

    function updateImageRendering() {
        // Preserve smooth Fit and the legacy CSS cutoff without a physical threshold.
        const atThreshold = pixelatedZoomThreshold === undefined
            ? !fit && scale >= 2 : scale*window.devicePixelRatio >= pixelatedZoomThreshold;
        const pixelated = imageRendering === "pixelated" ||
            (imageRendering === "auto" && atThreshold);
        surface.classList.toggle("is-pixelated", pixelated);
        visiblePreview?.classList.toggle("is-pixelated",pixelated);
    }

    function validatePixelatedZoomThreshold(value) {
        if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
            throw new RangeError("pixelatedZoomThreshold must be a positive finite number.");
        }
        return value;
    }

    function setPixelatedZoomThreshold(value) {
        pixelatedZoomThreshold = validatePixelatedZoomThreshold(value);
        updateImageRendering();
    }

    function setImageRendering(mode) {
        if (!["auto","pixelated","smooth"].includes(mode)) {
            throw new RangeError(`Unknown image rendering mode: ${mode}`);
        }
        imageRendering = mode;
        updateImageRendering();
    }

    function hideDownsample() {
        if (downsampleRequest !== undefined) cancelAnimationFrame(downsampleRequest);
        downsampleRequest = undefined;
        if (downsampled) downsampled.canvas.hidden = true;
        if (!visiblePreview) surface.classList.remove("has-downsample");
    }

    function cancelWheelZoomSettle() {
        clearTimeout(wheelZoomSettleTimer);
        wheelZoomSettleTimer = undefined;
    }

    // Publish the gesture phase even when only a linked peer uses a cap.
    function deferWheelZoomRaster() {
        const defer = deferResamplingDuringWheelZoom && scalarPlane &&
            (antialiasDownsampling || resampleFractionalEnlargement);
        if (!liveZoomMaxSide && !defer && !options.onViewChange) return;
        if (wheelZoomSettleTimer === undefined) {
            zoomPreview = undefined;
            if (liveZoomMaxSide || defer) hideDownsample();
        }
        cancelWheelZoomSettle();
        wheelZoomSettleTimer = setTimeout(() => {
            wheelZoomSettleTimer = undefined;
            queueDownsample();
            updateIndicator();
        },100);
    }

    function wantsZoomPreview() {
        return liveZoomMaxSide && (linkedZoomLive || wheelZoomSettleTimer !== undefined);
    }

    function hideLivePreview() {
        if (!visiblePreview) return;
        visiblePreview.remove();
        visiblePreview = undefined;
        surface.classList.remove("has-downsample");
    }

    function showLivePreview(canvas) {
        if (visiblePreview !== canvas) {
            hideDownsample();
            hideLivePreview();
            surface.after(canvas);
            visiblePreview = canvas;
        }
        // Live rasters are browser-scaled at the current viewport zoom.
        canvas.classList.toggle("is-pixelated",surface.classList.contains("is-pixelated"));
        canvas.style.width = surface.style.width;
        canvas.style.height = surface.style.height;
        canvas.style.maskImage = surface.style.maskImage;
        canvas.style.filter = surface.style.filter;
        surface.classList.add("has-downsample");
    }

    function previewCanvas(width,height) {
        const canvas = document.createElement("canvas");
        canvas.className = "image-viewport-picture image-viewport-downsample image-viewport-live-preview";
        canvas.setAttribute("aria-hidden","true");
        canvas.width = width;
        canvas.height = height;
        return {canvas,context:canvas.getContext("2d",{alpha:false})};
    }

    // Copy the installed raster once. CSS then moves and scales the same
    // preview with the source layout for the rest of the gesture.
    function showZoomPreview() {
        if (!zoomPreview) {
            const [width,height] = cappedPreviewSize(surface.naturalWidth ?? surface.width,
                surface.naturalHeight ?? surface.height,liveZoomMaxSide);
            if (!width || !height) return;
            const preview = previewCanvas(width,height);
            preview.context.drawImage(surface,0,0,width,height);
            zoomPreview = preview.canvas;
        }
        showLivePreview(zoomPreview);
    }

    function resetLivePreviews() {
        cancelWheelZoomSettle();
        linkedZoomLive = contrastLive = contrastDirty = fullPaintPending = false;
        hideLivePreview();
        zoomPreview = contrastPreview = undefined;
    }

    function setLiveZoomMaxSide(value) {
        const cap = validatePreviewCap(value);
        if (cap === liveZoomMaxSide) return;
        liveZoomMaxSide = cap;
        zoomPreview = undefined;
        queueDownsample();
    }

    function setLiveContrastMaxSide(value) {
        const cap = validatePreviewCap(value);
        if (cap === liveContrastMaxSide) return;
        liveContrastMaxSide = cap;
        contrastPreview = undefined;
        if (contrastLive) updateContrastPreview(true);
    }

    function setDeferResamplingDuringWheelZoom(enabled) {
        deferResamplingDuringWheelZoom = Boolean(enabled);
        queueDownsample();
    }

    function setAntialiasDownsampling(enabled) {
        antialiasDownsampling = Boolean(enabled);
        queueDownsample();
    }

    function setDownsamplingFilter(filter) {
        validateDownsamplingFilter(filter);
        if (filter === downsamplingFilter) return;
        downsamplingFilter = filter;
        downsampleDirty = true;
        queueDownsample();
    }

    function setResampleFractionalEnlargement(enabled) {
        resampleFractionalEnlargement = Boolean(enabled);
        queueDownsample();
    }

    function displayRasterTarget() {
        if (!scalarPlane || surface.hidden || signal.aborted || contrastLive || wantsZoomPreview() ||
                (deferResamplingDuringWheelZoom && wheelZoomSettleTimer !== undefined)) return;
        const physicalScale = scale*window.devicePixelRatio;
        const { width,height } = scalarPlane.bitmap;
        if (physicalScale === 1 && resampleFractionalEnlargement) return [width,height,"identity"];

        const w = Math.max(1,Math.round(width*physicalScale));
        const h = Math.max(1,Math.round(height*physicalScale));
        if (physicalScale < 1 && antialiasDownsampling) return [w,h,downsamplingFilter];
        if (physicalScale > 1 && physicalScale < 2 && resampleFractionalEnlargement) {
            return [w,h,"bilinear"];
        }
    }

    // Keep the original canvas as the layout, interaction, and export surface.
    // The pixel-aligned canvas only replaces the visible raster.
    function queueDownsample() {
        if (contrastLive && visiblePreview && visiblePreview === contrastPreview?.canvas) return;
        if (contrastLive || (wantsZoomPreview() && !surface.hidden)) {
            if (!contrastLive && zoomPreview && !fullPaintPending) showLivePreview(zoomPreview);
            else queueRender();
            return;
        }
        zoomPreview = undefined;
        const target = displayRasterTarget();
        if (!target) {
            hideLivePreview();
            hideDownsample();
            return;
        }
        const [w,h,mode] = target;
        if (!downsampleDirty && downsampled?.mode === mode &&
                downsampled.canvas.width === w && downsampled.canvas.height === h) {
            showDownsample();
            return;
        }
        // The queued callback uses the latest geometry and scalar pixels.
        if (downsampleRequest === undefined) {
            downsampleRequest = requestAnimationFrame(() => {
                downsampleRequest = undefined;
                drawDownsample();
            });
        }
    }

    function showDownsample() {
        hideLivePreview();
        downsampled.canvas.style.maskImage = surface.style.maskImage;
        downsampled.canvas.style.filter = surface.style.filter;
        downsampled.canvas.hidden = false;
        surface.classList.add("has-downsample");
        alignDownsample(surface.getBoundingClientRect());
    }

    function alignDownsample(picture) {
        if (!downsampled || downsampled.canvas.hidden || !surface.classList.contains("has-downsample")) return;
        const {canvas} = downsampled;
        const ratio = window.devicePixelRatio;
        // Present the backing raster at one device pixel per sample, and align
        // its origin to the same device grid. Keep layout and ROI geometry on
        // the unsnapped source surface.
        canvas.style.width = `${canvas.width/ratio}px`;
        canvas.style.height = `${canvas.height/ratio}px`;
        const x = Math.round(picture.left*ratio)/ratio-picture.left;
        const y = Math.round(picture.top*ratio)/ratio-picture.top;
        canvas.style.transform = `translate(${x}px,${y}px)`;
    }

    function drawDownsample() {
        const target = displayRasterTarget();
        if (!target) {
            hideDownsample();
            return;
        }
        const [w,h,mode] = target;
        if (!downsampled) {
            const canvas = document.createElement("canvas");
            canvas.className = "image-viewport-picture image-viewport-downsample";
            canvas.setAttribute("aria-hidden","true");
            const context = canvas.getContext("2d",{ alpha:false });
            if (!context) return;
            downsampled = {canvas,context};
        }
        const { canvas,context } = downsampled;
        if (surface.nextElementSibling !== canvas) surface.after(canvas);
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
            downsampled.bitmap = undefined;
            downsampled.rows = undefined;
        }
        const source = scalarPlane.bitmap;
        if (mode === "identity") {
            context.putImageData(source,0,0);
        } else {
            downsampled.bitmap ??= context.createImageData(w,h);
            resampleDisplayRaster(source,w,h,mode);
            context.putImageData(downsampled.bitmap,0,0);
        }
        downsampled.mode = mode;
        downsampleDirty = false;
        showDownsample();
    }

    function resampleDisplayRaster(source,w,h,mode) {
        if (mode === "bilinear") {
            bilinearResizeRGB(source,downsampled.bitmap);
        } else if (mode === "gaussian") {
            const kernelKey = `${source.width}:${source.height}:${w}:${h}`;
            if (downsampled.kernelKey !== kernelKey) {
                downsampled.kernelKey = kernelKey;
                downsampled.horizontal = gaussianDownsampleAxis(source.width,w);
                downsampled.vertical = gaussianDownsampleAxis(source.height,h);
                const capacity = downsampled.vertical.reduce((max,entry) => Math.max(max,entry.weights.length),1);
                downsampled.gaussianScratch = {
                    rows:Array.from({length:capacity},() => new Float64Array(w*3)),
                    rowKeys:new Int32Array(capacity),sum:new Float64Array(w*3)
                };
            }
            gaussianDownsampleRGB(source,downsampled.bitmap,downsampled.horizontal,downsampled.vertical,
                downsampled.gaussianScratch);
        } else {
            downsampled.rows ??= new Float64Array(6*w);
            areaAverageRGB(source,downsampled.bitmap,downsampled.rows);
        }
    }

    function refreshSize() {
        if (signal.aborted) return;
        if (!size[0] || !body.clientWidth || !body.clientHeight) return;
        const lockedScale = lockViewAspectRatio
            ? Math.min(body.clientWidth/size[0],body.clientHeight/size[1]) : undefined;
        scroll.classList.toggle("is-aspect-locked",lockViewAspectRatio);
        scroll.style.width = lockedScale === undefined ? "" : `${size[0]*lockedScale}px`;
        scroll.style.height = lockedScale === undefined ? "" : `${size[1]*lockedScale}px`;
        if (fit) scale = lockedScale ?? Math.min(scroll.clientWidth / size[0], scroll.clientHeight / size[1]);
        const width = `${scale * size[0]}px`;
        const height = `${scale * size[1]}px`;
        const resized = surface.style.width !== width || surface.style.height !== height;
        if (resized) {
            surface.style.width = width;
            surface.style.height = height;
            if (visiblePreview) {
                visiblePreview.style.width = width;
                visiblePreview.style.height = height;
            }
        }
        updateImageRendering();
        queueDownsample();
        updateZoomReadout();
        if (resized || roiNeedsLayout) {
            roi.render();
            roiNeedsLayout = false;
        }
        updateIndicator();
    }

    function actualSizeScale() {
        return 1/window.devicePixelRatio;
    }

    function updateZoomReadout() {
        const actual = scale === actualSizeScale();
        updateBottomInfo();
        viewGroup.update(fit ? "fit" : actual ? "actual" : "",fit || actual);
    }

    function setZoom(next, useFit, clientX, clientY) {
        if (surface.hidden) {
            fit = useFit;
            scale = next;
            scroll.classList.toggle("is-fit", fit);
            updateZoomReadout();
            return;
        }
        const view = scroll.getBoundingClientRect();
        const targetX = clientX ?? view.left + scroll.clientWidth / 2;
        const targetY = clientY ?? view.top + scroll.clientHeight / 2;
        const before = surface.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (targetX - before.left) / before.width));
        const y = Math.max(0, Math.min(1, (targetY - before.top) / before.height));

        fit = useFit;
        scale = next;
        scroll.classList.toggle("is-fit", fit);
        refreshSize();
        if (!fit) {
            const after = surface.getBoundingClientRect();
            scroll.scrollLeft += after.left + x * after.width - targetX;
            scroll.scrollTop += after.top + y * after.height - targetY;
        }
        updateIndicator();
    }

    scroll.classList.add("is-fit");
    let resizeFrame;
    const resizeObserver = new ResizeObserver(() => {
        if (signal.aborted) return;
        cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => {
            const state = lockViewAspectRatio && !fit ? getView() : undefined;
            refreshSize();
            if (state) {
                centerView(state.center);
                updateIndicator();
            }
        });
    });
    resizeObserver.observe(body);
    function refreshPhysicalDisplay() {
        updateImageRendering();
        queueDownsample();
        updateZoomReadout();
    }

    // A monitor change can change DPR without changing the pane's CSS size.
    // Re-arm the query for the new DPR after each transition.
    function watchDisplayPixelRatio() {
        const resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        listen(resolution,"change",() => {
            refreshPhysicalDisplay();
            watchDisplayPixelRatio();
        },{once:true});
    }

    listen(window,"resize",refreshPhysicalDisplay);
    watchDisplayPixelRatio();
    listen(scroll, "scroll", updateIndicator, { passive: true });

    listen(scroll, "wheel", event => {
        if (surface.hidden || (!event.altKey && !event.shiftKey)) return;
        const mode = event.deltaMode;
        const unit = mode === 1 ? 16 : mode === 2 ? scroll.clientHeight : 1;
        if (event.altKey) {
            event.preventDefault();
            const delta = Math.max(-500, Math.min(500, event.deltaY * unit));
            deferWheelZoomRaster();
            setZoom(Math.max(0.02, Math.min(64, scale * Math.exp(-delta * 0.003))),
                false, event.clientX, event.clientY);
        } else if (scroll.scrollWidth > scroll.clientWidth) {
            event.preventDefault();
            scroll.scrollLeft += (event.deltaX || event.deltaY) * unit;
        }
    }, { passive: false });

    function syncCursor() {
        scroll.classList.toggle("can-pan", pan || space);
        scroll.classList.toggle("is-panning", Boolean(drag));
        scroll.classList.toggle("is-drawing", !pan && !space && activeTool !== "select");
        panButton.setAttribute("aria-pressed", pan);
        selectGroup.update(activeTool,!pan && selectTools.some(item => item[0] === activeTool));
        drawGroup.update(activeTool,!pan && drawTools.some(item => item[0] === activeTool));
        updateBottomInfo();
    }
    listen(panButton, "click", () => {
        pan = !pan;
        syncCursor();
        scroll.focus({ preventScroll: true });
    });

    function focusFromPointer() {
        // Track how focus was acquired so keyboard users retain a focus indicator.
        scroll.dataset.pointerFocus = "";
        if (document.activeElement !== scroll && contextMenu.hidden) scroll.focus({ preventScroll: true });
        activate();
    }
    listen(scroll, "pointerenter", event => {
        if (event.pointerType !== "touch" && !event.buttons) focusFromPointer();
    });
    listen(scroll, "pointerdown", event => {
        focusFromPointer();
        if (event.button !== 0 || !(space || pan) || surface.hidden) return;
        event.preventDefault();
        drag = { x: event.clientX, y: event.clientY, left: scroll.scrollLeft, top: scroll.scrollTop };
        scroll.setPointerCapture(event.pointerId);
        syncCursor();
    });
    listen(scroll, "pointermove", event => {
        if (event.pointerType !== "touch" && !event.buttons && document.activeElement !== scroll) {
            focusFromPointer();
        }
        if (!drag) return;
        scroll.scrollLeft = drag.left + drag.x - event.clientX;
        scroll.scrollTop = drag.top + drag.y - event.clientY;
    });
    function endDrag() { drag = undefined; syncCursor(); }
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
        listen(scroll,event, endDrag);
    }
    function clearSpace() { space = false; endDrag(); }
    listen(scroll, "blur", () => {
        delete scroll.dataset.pointerFocus;
        clearSpace();
    });
    window.addEventListener("blur", clearSpace,{ signal });

    function updateTopInfo() {
        const indices = frame.indices || coordinates;
        const dimensions = frame.dimensions || counts;
        const axes = ["C", "Z", "T"].flatMap((name, i) => dimensions[i] > 1 ? [`${name} ${indices[i]}/${dimensions[i]}`] : []);
        const channel = frame.composite ? "Composite" : frame.channel;
        topInfo.style.color = frame.composite ? "" : frame.channelColor || "";
        topInfo.value = [frame.name, `${size[0]} × ${size[1]}`, frame.type, channel, ...axes].filter(Boolean).join(" · ");
    }

    function updateBottomInfo() {
        // Keep each returned value paired with its own coordinates while the cursor moves.
        const value = sample?.Value;
        const formatted = typeof value === "number"
            ? formatPixelValue?.(value,{ x:sample.X,y:sample.Y,frame })
            : undefined;
        const position = sample ? `(${sample.X}, ${sample.Y}) ${formatted === undefined ? value : formatted}`
            : pixel ? `(${pixel[0]}, ${pixel[1]})` : "";
        const hints = {
            polygon: "Click vertices · Enter to finish",
            marquee: "Drag a rectangle · Shift to add",
            lasso: "Drag around overlays · Shift to add"
        };
        const hint = pan || space ? "Click and drag to pan" : hints[activeTool];
        const percentage = `${Math.round(100 * scale * window.devicePixelRatio)}%`;
        const zoom = fit ? `Fit · ${percentage}` : `Zoom ${percentage}`;
        bottomInfo.value = [position, zoom, hint].filter(Boolean).join(" · ");
    }

    function updateNavigation(dimensions, enabled, indices = coordinates) {
        dimensions.forEach((value, i) => {
            counts[i] = value;
            coordinates[i] = Math.min(indices[i], value);
        });
        planeNavigation = enabled;
        updateTopInfo();
    }

    function setCoordinate(index, value) {
        const next = Math.max(1, Math.min(counts[index], value));
        if (next === coordinates[index]) return;
        coordinates[index] = next;
        requestPlane();
    }

    function requestPlane() {
        if (signal.aborted) return;
        cancelPresentation();
        planePending = true;
        clearPixel();
        onPlaneChange(coordinates.slice(),{ composite });
    }

    // Stop preparation while retaining the last installed image and mask.
    function cancelPresentation() {
        ++sourceRevision;
        cancelLoad();
        cancelLoad = () => {};
        cancelRenderRequest();
        resetLivePreviews();
        planePending = false;
    }

    function setComposite(enabled, notify = true) {
        const next = Boolean(enabled) && compositeAvailable;
        if (next === composite) return;
        composite = next;
        if (notify) requestPlane();
    }

    function clearPixel() {
        pixel = undefined;
        sample = undefined;
        pendingPixel = undefined;
        clearTimeout(lookupTimer);
        lookupTimer = undefined;
        updateBottomInfo();
    }

    function requestPixel() {
        lookupTimer = undefined;
        if (signal.aborted || !pendingPixel || requestedPixel) return;
        nextLookup = performance.now() + 40;
        requestedPixel = pendingPixel;
        pendingPixel = undefined;
        onPixel(requestedPixel);
    }

    function schedulePixel() {
        if (pendingPixel && !requestedPixel && lookupTimer === undefined) {
            lookupTimer = setTimeout(requestPixel, Math.max(0, nextLookup - performance.now()));
        }
    }

    listen(scroll, "pointermove", event => {
        if (surface.hidden || (!canvasFrame && !frame.token) || drag || bottomInfo.hidden || planePending) return;
        const picture = surface.getBoundingClientRect();
        const x = Math.floor((event.clientX - picture.left) * size[0] / picture.width) + 1;
        const y = Math.floor((event.clientY - picture.top) * size[1] / picture.height) + 1;
        if (x < 1 || x > size[0] || y < 1 || y > size[1]) { clearPixel(); return; }
        if (pixel?.[0] === x && pixel?.[1] === y) return;
        pixel = [x, y];
        if (scalarPlane) {
            sample = { X:x, Y:y, Value:scalarSampleValue(scalarPlane.samples[(y-1)*size[0]+x-1],scalarPlane.encoding) };
            updateBottomInfo();
            return;
        }
        if (renderedPlanes) {
            readRenderedPixel();
            return;
        }
        updateBottomInfo();
        pendingPixel = { token: frame.token, x, y };
        schedulePixel();
    });
    listen(scroll, "pointerleave", clearPixel);
    listen(scroll, "scroll", clearPixel, { passive: true });

    listen(root, "keydown", event => {
        if (event.defaultPrevented) return;
        if (event.metaKey && event.shiftKey && !event.altKey && !event.ctrlKey &&
            event.code === "KeyM" && compositeAvailable && !surface.hidden) {
            event.preventDefault();
            if (!event.repeat) setComposite(!composite);
            return;
        }
        if (event.key === "Escape") {
            clearSpace();
            chooseTool("select");
            groups.forEach(group => group.close());
        }
    });
    listen(scroll, "keydown", event => {
        if (event.code === "Space") {
            event.preventDefault();
            space = true;
            syncCursor();
        } else if (planeNavigation) {
            const index = event.key === "ArrowLeft" || event.key === "ArrowRight" ? event.shiftKey ? 2 : 0
                : event.key === "ArrowUp" || event.key === "ArrowDown" ? 1 : -1;
            if (index < 0) return;
            event.preventDefault();
            setCoordinate(index, coordinates[index] + (["ArrowUp", "ArrowRight"].includes(event.key) ? 1 : -1));
        }
    });
    listen(scroll, "keyup", event => {
        if (event.code === "Space") { space = false; syncCursor(); }
    });

    function showMessage(text) {
        message.textContent = text;
        message.hidden = !text;
    }

    function setColorbar(style) {
        colorbar.hidden = !style?.colors?.length || !decorations.colorbar;
        if (!style?.colors?.length) return;
        find(".image-viewport-gradient").style.background = `linear-gradient(to top,${style.colors.join(",")})`;
        updateColorbarLabels(style);
    }

    function updateColorbarLabels(style) {
        if (!style?.colors?.length) return;
        const [high,low] = colorbar.querySelectorAll(".image-viewport-labels span");
        // Export reads these text nodes, so both paths share the exact labels.
        const format = (value, endpoint) => {
            const formatted = formatColorbarValue?.(value,{ endpoint,frame });
            if (formatted !== undefined) return formatted;
            return frame.integer ? String(Math.round(value)) : String(Number(value.toPrecision(6)));
        };
        high.textContent = format(style.limits[1],"high");
        low.textContent = format(style.limits[0],"low");
    }

    // Use the same presentation and stale-work paths as the synchronous APIs.
    async function showFrame(data, { type = "png", mask } = {}) {
        if (signal.aborted) return "stale";
        const revision = ++sourceRevision;
        cancelLoad();
        cancelLoad = () => {};
        cancelRenderRequest();
        planePending = true;
        requestedPixel = undefined;
        clearPixel();
        let pending;
        try {
            const sourceSize = validatedPlaneSize(data.sourceSize);
            // An omitted mask uses the normal source-identity retention rules.
            let nextMask = mask === null ? null : undefined;
            if (mask !== undefined && mask !== null) {
                if (typeof mask !== "string" || !mask) throw new TypeError("Expected a base64 PNG mask or null.");
                pending = prepareMask(mask,sourceSize);
                cancelLoad = pending.cancel;
                await pending.ready;
                if (revision !== sourceRevision || signal.aborted) return "stale";
                nextMask = pending;
            }
            // The frame path takes over cancellation once mask preparation is complete.
            cancelLoad = () => {};
            switch (type) {
                case "png":
                    if (!data.png) throw new TypeError("Expected a base64 PNG frame.");
                    return await showImage(data,nextMask,revision);
                case "scalar":
                    return showScalarPlane(data,nextMask,revision);
                case "rendered":
                    return showRenderedPlanes(data,nextMask,revision);
                default:
                    throw new TypeError("Unknown viewport frame type.");
            }
        } catch (error) {
            if (revision !== sourceRevision || signal.aborted) return "stale";
            showMessage(`Could not display frame: ${error.message}`);
            return "error";
        } finally {
            pending?.cancel();
            if (revision === sourceRevision) {
                cancelLoad = () => {};
                planePending = false;
            }
        }
    }

    async function showImage(data, nextMask, revision) {
        if (signal.aborted) return "stale";
        const prepared = revision !== undefined;
        revision ??= ++sourceRevision;
        cancelLoad();
        cancelLoad = () => {};
        cancelRenderRequest();
        planePending = true;
        requestedPixel = undefined;
        clearPixel();
        if (!data.png) {
            frame = {};
            releaseCanvasFrame();
            releaseImage();
            surface.hidden = true;
            setMask(null);
            setColorbar(null);
            showMessage(data.message || "");
            updateIndicator();
            planePending = false;
            return "empty";
        }
        let url;
        try {
            const bytes = Uint8Array.from(atob(data.png), byte => byte.charCodeAt(0));
            url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        } catch (error) {
            showMessage(`Could not prepare the image: ${error.message}`);
            planePending = false;
            return "error";
        }

        const preview = new Image();
        let active = true;
        const timer = setTimeout(() => showMessage("The browser is taking longer than expected to load this image."), 10000);
        cancelLoad = () => {
            active = false;
            clearTimeout(timer);
            preview.removeAttribute("src");
            URL.revokeObjectURL(url);
            nextMask?.cancel();
        };
        showMessage(surface.hidden ? "Loading image…" : "");
        // Load away from layout before swapping the displayed source.
        preview.src = url;
        try {
            await preview.decode();
            if (!active || revision !== sourceRevision) return "stale";
            const sourceSize = data.sourceSize?.length ? data.sourceSize : [preview.naturalWidth, preview.naturalHeight];
            releaseCanvasFrame();
            releaseImage();
            imageURL = url;
            if (prepared) {
                // Mount the already decoded element instead of loading the PNG a second time.
                preview.className = image.className;
                preview.style.cssText = image.style.cssText;
                preview.draggable = false;
                image.replaceWith(preview);
                image = surface = preview;
            } else image.src = url;
            image.alt = data.name || "Selected image";
            presentFrame(data,sourceSize,nextMask);
            return "ready";
        } catch {
            if (!active || revision !== sourceRevision) return "stale";
            showMessage("The browser could not display this image.");
            return "error";
        } finally {
            clearTimeout(timer);
            if (active) {
                cancelLoad = () => {};
                if (imageURL !== url) URL.revokeObjectURL(url);
                planePending = false;
            }
        }
    }

    // Keep source identity, calibration, overlays and view state on the normal frame path.
    function presentFrame(data, sourceSize, nextMask) {
        resetLivePreviews();
        const changedSize = size[0] !== sourceSize[0] || size[1] !== sourceSize[1];
        const changedSource = changedSize || frame.file !== data.file;
        if (changedSource) roiNeedsLayout = true;
        size = sourceSize;
        surface.hidden = false;
        frame = data;
        if (nextMask !== undefined || changedSource) {
            ++maskRevision;
            cancelMaskLoad();
            cancelMaskLoad = () => {};
            replaceMask(nextMask?.url,nextMask?.png,false);
        }
        roi.setImage(data.file,size[0],size[1]);
        for (const layer of layers.values()) layer.setAttribute("viewBox",`0 0 ${size[0]} ${size[1]}`);
        setColorbar(data.colorbar);
        updateTopInfo();
        if (changedSize) scroll.scrollTop = scroll.scrollLeft = 0;
        updateMask(false);
        refreshSize();
        showMessage("");
    }

    function cancelRenderRequest() {
        if (renderRequest === undefined) return;
        cancelAnimationFrame(renderRequest);
        renderRequest = undefined;
    }

    function releaseCanvasFrame() {
        resetLivePreviews();
        cancelRenderRequest();
        hideDownsample();
        downsampled?.canvas.remove();
        downsampled = undefined;
        downsampleDirty = true;
        renderedPlanes = scalarPlane = canvasFrame = undefined;
        if (surface === image) return;
        // Preserve the scroll extent while swapping the two render surfaces.
        image.style.width = surface.style.width;
        image.style.height = surface.style.height;
        image.hidden = surface.hidden;
        surface.replaceWith(image);
        surface.width = surface.height = 0;
        image.style.filter = surface.style.filter;
        surface = image;
        roiNeedsLayout = true;
    }

    function prepareCanvasFrame(width,height) {
        if (canvasFrame?.bitmap.width === width && canvasFrame.bitmap.height === height) return canvasFrame;
        const canvas = document.createElement("canvas");
        canvas.className = "image-viewport-picture";
        canvas.setAttribute("role","img");
        canvas.style.width = surface.style.width;
        canvas.style.height = surface.style.height;
        canvas.style.filter = surface.style.filter;
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d",{ alpha:false });
        if (!context) throw new Error("Could not create an image canvas.");
        const bitmap = context.createImageData(width,height);
        return { canvas,context,bitmap };
    }

    function mountCanvasFrame(next, metadata, sourceSize, nextMask) {
        cancelLoad();
        cancelLoad = () => {};
        cancelRenderRequest();
        releaseImage();
        requestedPixel = undefined;
        planePending = false;
        clearPixel();
        if (surface !== next.canvas) {
            surface.replaceWith(next.canvas);
            // Drop the old backing store even if an app retained the element.
            if (surface !== image) surface.width = surface.height = 0;
            surface = next.canvas;
            roiNeedsLayout = true;
        }
        canvasFrame = next;
        surface.setAttribute("aria-label",metadata.name || "Selected image");
        presentFrame({ ...metadata,png:undefined },sourceSize,nextMask);
    }

    function showScalarPlane(data, nextMask, revision) {
        if (signal.aborted) return "stale";
        const { sourceSize, samples, sampleType, limits, lut, encoding, ...metadata } = data;
        const [width,height] = validatedPlaneSize(sourceSize);
        const values = scalarPlaneSamples(samples,sampleType,width*height);
        const affine = validateScalarEncoding(encoding,values.constructor);
        validateScalarLimits(limits);
        const colors = scalarDisplayColors(lut);
        if (frame.file !== metadata.file || size[0] !== width || size[1] !== height) hideDownsample();
        if (revision === undefined) ++sourceRevision;
        const next = prepareCanvasFrame(width,height);
        const rendered = { ...next,samples:values,encoding:affine,packed:new Uint32Array(next.bitmap.data.buffer),limits:[...limits],colors };
        paintScalarPlane(rendered,limits,colors);
        renderedPlanes = undefined;
        scalarPlane = rendered;
        downsampleDirty = true;
        mountCanvasFrame(next,{
            ...metadata, composite:false, integer:!affine && !(values instanceof Float32Array || values instanceof Float64Array),
            colorbar:scalarColorbar(limits,colors)
        },[width,height],nextMask);
        return "ready";
    }

    function showRenderedPlanes(data, nextMask, revision) {
        if (signal.aborted) return "stale";
        const { sourceKey, sourceSize, planes, parameters, render, readPixel, blend, ...metadata } = data;
        if (typeof sourceKey !== "string" || !sourceKey || (blend === undefined && typeof render !== "function") ||
            (blend !== undefined && render !== undefined) ||
            (readPixel !== undefined && typeof readPixel !== "function")) {
            throw new TypeError("A rendered source requires a sourceKey and either a blend or a synchronous render callback.");
        }
        const [width,height] = validatedPlaneSize(sourceSize);
        const previous = renderedPlanes?.sourceKey === sourceKey &&
            renderedPlanes.width === width && renderedPlanes.height === height ? renderedPlanes.cache : undefined;
        const { cache,named,encodings } = decodeRenderedPlanes(planes,width,height,previous);
        revision ??= ++sourceRevision;
        const next = prepareCanvasFrame(width,height);
        const painter = blend === undefined ? render :
            previous && renderedPlanes.blend === blend ? renderedPlanes.render : createImage5DBlend(blend);
        const reader = readPixel ?? (blend === undefined ? undefined : image5DBlendReadout);
        const state = { sourceKey,width,height,cache,planes:named,encodings,blend,render:painter,readPixel:reader,
            parameters,nextParameters:parameters };
        renderPlanePixels(state,next,parameters);
        if (revision !== sourceRevision || signal.aborted) return "stale";
        next.context.putImageData(next.bitmap,0,0);
        renderedPlanes = state;
        scalarPlane = undefined;
        hideDownsample();
        downsampleDirty = true;
        mountCanvasFrame(next,{ ...metadata,file:metadata.file ?? sourceKey },[width,height],nextMask);
        return "ready";
    }

    function setRenderParameters(parameters, sourceKey = renderedPlanes?.sourceKey, {live = false} = {}) {
        if (signal.aborted || planePending || !renderedPlanes || renderedPlanes.sourceKey !== sourceKey) return false;
        renderedPlanes.nextParameters = parameters;
        updateContrastPreview(live);
        return true;
    }

    function updateContrastPreview(live) {
        contrastLive = Boolean(live && liveContrastMaxSide);
        contrastDirty = contrastLive;
        fullPaintPending = true;
        queueRender();
    }

    // A single animation frame consumes the latest style and gesture state.
    function queueRender() {
        if (renderRequest !== undefined || signal.aborted) return;
        renderRequest = requestAnimationFrame(() => {
            renderRequest = undefined;
            try {
                if (contrastLive) {
                    if (contrastDirty) paintContrastPreview();
                    return;
                }
                if (fullPaintPending) flushFullPaint();
                if (wantsZoomPreview() && !surface.hidden) showZoomPreview();
                else {
                    // We are already in an animation frame. Paint the settled
                    // raster now when a full scalar repaint invalidated it.
                    if (downsampleRequest !== undefined) {
                        cancelAnimationFrame(downsampleRequest);
                        downsampleRequest = undefined;
                        drawDownsample();
                    }
                }
            } catch (error) {
                showMessage(`Could not render image: ${error.message}`);
            }
        });
    }

    function flushFullPaint() {
        if (!fullPaintPending) return;
        fullPaintPending = false;
        zoomPreview = undefined;
        if (scalarPlane) {
            paintScalarPlane(scalarPlane,scalarPlane.limits,scalarPlane.colors);
            downsampleDirty = true;
        } else if (renderedPlanes) redrawRenderedPlanes(renderedPlanes);
        if (!contrastLive && !wantsZoomPreview()) queueDownsample();
    }

    // Cache typed samples in display order without expanding affine codes.
    // Use the same source indices for all planes so blends stay registered.
    function paintContrastPreview() {
        if (!contrastPreview) {
            const {width,height} = canvasFrame.bitmap;
            const [w,h] = cappedPreviewSize(width,height,liveContrastMaxSide);
            const preview = previewCanvas(w,h);
            preview.bitmap = preview.context.createImageData(w,h);
            if (scalarPlane) {
                preview.samples = samplePreviewPlane(scalarPlane.samples,width,height,w,h);
                preview.encoding = scalarPlane.encoding;
                preview.packed = new Uint32Array(preview.bitmap.data.buffer);
            } else {
                const {planes,encodings,render,blend} = renderedPlanes;
                const samples = new Map();
                const named = Object.fromEntries(Object.entries(planes).map(([name,values]) => {
                    if (!samples.has(values)) samples.set(values,samplePreviewPlane(values,width,height,w,h));
                    return [name,samples.get(values)];
                }));
                preview.state = {planes:Object.freeze(named),encodings,width:w,height:h,
                    render:blend === undefined ? render : createImage5DBlend(blend)};
            }
            contrastPreview = preview;
        }
        const preview = contrastPreview;
        if (scalarPlane) paintScalarPlane(preview,scalarPlane.limits,scalarPlane.colors);
        else {
            const parameters = renderedPlanes.nextParameters;
            renderPlanePixels(preview.state,preview,parameters);
            preview.context.putImageData(preview.bitmap,0,0);
            renderedPlanes.parameters = parameters;
            if (pixel) readRenderedPixel();
        }
        showLivePreview(preview.canvas);
        contrastDirty = false;
    }

    function redrawRenderedPlanes(state) {
        const revision = sourceRevision;
        const next = canvasFrame;
        const parameters = state.nextParameters;
        renderPlanePixels(state,next,parameters);
        if (revision !== sourceRevision || renderedPlanes !== state || signal.aborted) return;
        next.context.putImageData(next.bitmap,0,0);
        state.parameters = parameters;
        showMessage("");
        if (pixel) readRenderedPixel();
    }

    function readRenderedPixel() {
        const [x,y] = pixel;
        const { planes,encodings,parameters,width,height,readPixel } = renderedPlanes;
        const index = (y-1)*width+x-1;
        const samples = Object.fromEntries(Object.entries(planes).map(([name,values]) => [name,scalarSampleValue(values[index],encodings[name])]));
        const value = readPixel?.({ samples,planes,encodings,parameters,width,height,x,y,index });
        sample = value == null ? undefined : { X:x,Y:y,Value:value };
        updateBottomInfo();
    }

    function setScalarDisplay({ limits = scalarPlane?.limits, lut } = {}, {live = false} = {}) {
        if (!scalarPlane || signal.aborted) return false;
        validateScalarLimits(limits);
        const colors = lut === undefined ? scalarPlane.colors : scalarDisplayColors(lut);
        scalarPlane.limits = [...limits];
        scalarPlane.colors = colors;
        if (liveContrastMaxSide) updateContrastPreview(live);
        else {
            paintScalarPlane(scalarPlane,limits,colors);
            downsampleDirty = true;
            queueDownsample();
        }
        frame.colorbar = scalarColorbar(limits,colors);
        setColorbar(frame.colorbar);
        return true;
    }

    function releaseImage() {
        image.removeAttribute("src");
        if (imageURL) URL.revokeObjectURL(imageURL);
        imageURL = undefined;
    }

    function dispose() {
        if (signal.aborted) return;
        listeners.abort();
        resizeObserver.disconnect();
        cancelAnimationFrame(resizeFrame);
        cancelAnimationFrame(viewFrame);
        clearTimeout(lookupTimer);
        cancelLoad();
        cancelLoad = () => {};
        ++maskRevision;
        cancelMaskLoad();
        cancelMaskLoad = () => {};
        replaceMask(undefined);
        releaseCanvasFrame();
        releaseImage();
        frame = {};
        layers.clear();
        roi.dispose();
        closeSubmenu();
        root.remove();
    }

    // Resolve visibility from the displayed decorations, including unavailable
    // calibration or colorbar data. Omitted output options follow the viewport.
    function exportDecorations(included = {}) {
        const entry = (key, label, element) => ({
            label, element, visible:included[key] !== false && !overlays.hidden && !element.hidden
        });
        return {
            indicator:entry("indicator","Viewport indicator",map),
            colorbar:{ ...entry("colorbar","Colorbar",colorbar), colors:frame.colorbar?.colors },
            scale:entry("scale","Scale bar",scaleBar)
        };
    }

    let adjustButton;
    if (options.onAdjustImage) {
        adjustButton = document.createElement("button");
        adjustButton.type = "button";
        adjustButton.className = "viewport-icon-button";
        adjustButton.dataset.action = "adjustImage";
        adjustButton.title = "Adjust image";
        adjustButton.setAttribute("aria-label","Adjust image");
        adjustButton.setAttribute("aria-haspopup","dialog");
        adjustButton.setAttribute("aria-expanded","false");
        adjustButton.disabled = true;
        const icon = document.createElement("span");
        setHTMLIcon(icon,"sliders");
        adjustButton.append(icon);
        toolbar.append(adjustButton);
        listen(adjustButton,"click",() => {
            if (submenuTrigger === adjustButton) { closeContext(true); return; }
            closeContext();
            activate();
            mountSubmenu(adjustButton,"Adjust image",() => renderAdjustment(displayContext()),true);
            const bounds = adjustButton.getBoundingClientRect();
            const below = bounds.bottom + contextSubmenu.offsetHeight <= document.documentElement.clientHeight;
            const y = below || bounds.top < contextSubmenu.offsetHeight ? bounds.bottom : bounds.top-contextSubmenu.offsetHeight;
            positionPopup(contextSubmenu,bounds.left,y);
            focusSubmenu(true);
        });
    }

    const output = createSVGOutput(toolbar,(outputSize,physicalScale,included,visibleAreaOnly = true) => {
        // Capture the most recent drag value even if its animation frame has not run.
        flushFullPaint();
        return viewportSVG(surface,scroll,frame,size,
            [...layers.values(),drawingLayer],maskEnabled ? maskPNG : undefined,outputSize,physicalScale,
            exportDecorations(included),visibleAreaOnly);
    },{
        ...options, signal,
        getExportSize:() => viewportExportBounds(surface,scroll,frame,size,false),
        getVisibleExportSize:() => viewportExportBounds(surface,scroll,frame,size),
        lockExportAspectRatio:() => true,
        exportDecorations
    },"image");
    output.setVisible(false);
    setImageRendering(options.imageRendering ?? "auto");
    syncCursor();
    const closeToolMenus = () => {
        groups.forEach(group => group.close());
        if (adjustButton && submenuTrigger === adjustButton) closeSubmenu();
    };
    const toolbarStrip = addScrollableToolbar(toolbar,{
        signal,
        onToggle() {
            closeToolMenus();
            updateIndicator();
        },
        onScroll:closeToolMenus
    });
    const toolbarTools = toolbarStrip.tools;
    return {
        dispose, decorations, setDecoration, setDecorationStyle, calibration,
        toSVG:output.toSVG, copySVG:output.copySVG, exportSVG:output.exportSVG, exportGraphic:output.exportGraphic,
        setToolbarPlacement, setImageRendering, setPixelatedZoomThreshold, getView, setView, setLayer, setComposite, setMask, setMaskVisible,
        setLockViewAspectRatio,
        get lockViewAspectRatio() { return lockViewAspectRatio; },
        get maskVisible() { return Boolean(maskURL && maskEnabled); },
        setContextActionVisible(id, visible) {
            if (visible) hiddenContextActions.delete(id);
            else hiddenContextActions.add(id);
            if (!contextMenu.hidden) closeContext(true);
        },
        setContextActions(actions) {
            contextActions = actions;
            if (!contextMenu.hidden) closeContext(true);
        },
        get composite() { return composite; },
        setCompositeAvailable(available) {
            compositeAvailable = Boolean(available);
            if (!compositeAvailable) setComposite(false,false);
        },
        setToolMode(mode) {
            if (mode === "pan") {
                pan = true;
                syncCursor();
            } else if (mode === "select" || [...selectTools,...drawTools].some(([id]) => id === mode)) {
                chooseTool(mode);
            } else throw new RangeError(`Unknown viewport tool: ${mode}`);
        },
        setLayerVisible(id,visible) {
            layers.get(id)?.classList.toggle("is-hidden",!visible);
        },
        setToolGroupVisible(name,visible) {
            if (name === "mask") {
                maskToolVisible = Boolean(visible);
                updateMask();
                return;
            }
            if (name === "decorations") {
                for (const button of decorationButtons.values()) button.hidden = !visible;
                updateIndicator();
                return;
            }
            const group = [...toolbarTools.children].find(node => node.dataset.group === name || node.dataset.action === name);
            if (group) group.hidden = !visible;
            groups.forEach(group => group.close());
            updateIndicator();
        },
        addToolbarButton({ label, icon, onClick }) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "viewport-icon-button";
            button.title = label;
            button.setAttribute("aria-label",label);
            button.append(icon ?? label);
            button.addEventListener("click",() => onClick?.(button));
            toolbarTools.append(button);
            updateIndicator();
            return button;
        },
        addToolbarGroup({ id, label, tools, onSelect }) {
            if (!id || id === "decorations" || [...toolbarTools.children].some(node => node.dataset.group === id || node.dataset.action === id)) {
                throw new RangeError(`Invalid or reserved viewport toolbar group ID: ${id}`);
            }
            if (!tools?.length || new Set(tools.map(tool => tool.id)).size !== tools.length) {
                throw new RangeError("A toolbar group requires tools with unique IDs.");
            }
            // Use the same split-button implementation as the built-in tools.
            const node = document.createElement("div");
            node.dataset.group = id;
            const entries = tools.map(tool => [tool.id,tool.label,
                tool.icon instanceof Node ? tool.icon : document.createTextNode(tool.icon ?? tool.label.slice(0,1))]);
            const group = toolGroup(node,label,entries,value => onSelect?.(value));
            toolbarTools.append(node);
            updateIndicator();
            return group;
        },
        get image() { return surface; },
        scroll, coordinates, updateNavigation, cancelPresentation, showFrame, showImage, showScalarPlane, setScalarDisplay, showRenderedPlanes, setRenderParameters, refreshSize, roi,
        setChannel(c) { setCoordinate(0,c); },
        showPixel(result) {
            if (requestedPixel?.token !== result.Token || requestedPixel.x !== result.X || requestedPixel.y !== result.Y) return;
            requestedPixel = undefined;
            if (frame.token === result.Token && pixel && !planePending && result.Value !== "") {
                sample = result;
                updateBottomInfo();
            }
            schedulePixel();
        },
        setPixelValueFormatter(formatter) {
            formatPixelValue = formatter;
            updateBottomInfo();
        },
        setColorbarValueFormatter(formatter) {
            formatColorbarValue = formatter;
            updateColorbarLabels(frame.colorbar);
        },
        setAntialiasDownsampling,
        setDownsamplingFilter,
        setResampleFractionalEnlargement,
        setLiveZoomMaxSide,
        setLiveContrastMaxSide,
        setDeferResamplingDuringWheelZoom,
        setFilter(value) {
            surface.style.filter = value;
            if (downsampled) downsampled.canvas.style.filter = value;
            if (visiblePreview) visiblePreview.style.filter = value;
        }
    };
}

function validatedPlaneSize(sourceSize) {
    if (sourceSize?.length !== 2 || ![...sourceSize].every(value => Number.isSafeInteger(value) && value > 0) ||
        !Number.isSafeInteger(sourceSize[0]*sourceSize[1])) throw new RangeError("Invalid scalar plane dimensions.");
    return sourceSize;
}

// Cache the latest revision of each key for one mounted source.
function decodeRenderedPlanes(planes, width, height, previous) {
    const entries = Object.entries(planes ?? {});
    if (!entries.length) throw new RangeError("A rendered image requires at least one named scalar plane.");
    const cache = new Map(previous);
    const seen = new Map();
    const encodings = Object.create(null);
    const named = Object.fromEntries(entries.map(([name,record]) => {
        const { key,revision,samples,sampleType,sourceSize,encoding } = record;
        if (typeof key !== "string" || !key || !(typeof revision === "string" || Number.isSafeInteger(revision))) {
            throw new TypeError(`Plane "${name}" requires a stable key and revision.`);
        }
        if (sourceSize && (sourceSize.length !== 2 || sourceSize[0] !== width || sourceSize[1] !== height)) {
            throw new RangeError(`Plane "${name}" must match the rendered source dimensions.`);
        }
        const duplicate = seen.get(key);
        if (duplicate && (duplicate.revision !== revision || !sameScalarEncoding(duplicate.encoding,encoding))) {
            throw new RangeError(`Conflicting revisions or encodings for plane "${key}".`);
        }
        const cached = duplicate ?? previous?.get(key);
        let entry = cached;
        if (cached?.revision !== revision || !sameScalarEncoding(cached.encoding,encoding)) {
            const values = scalarPlaneSamples(samples,sampleType,width*height);
            entry = { revision,values,encoding:validateScalarEncoding(encoding,values.constructor) };
        }
        if (sampleType && entry.values.constructor !== scalarPlaneTypes[sampleType]) {
            throw new TypeError(`Plane "${name}" has a sample type that does not match its cached data.`);
        }
        cache.set(key,entry);
        seen.set(key,entry);
        if (entry.encoding) encodings[name] = entry.encoding;
        return [name,entry.values];
    }));
    return { cache,named:Object.freeze(named),encodings:Object.freeze(encodings) };
}

function renderPlanePixels(state, canvas, parameters) {
    const { planes,encodings,width,height,render } = state;
    const result = render({ planes,encodings,parameters,width,height,rgba:canvas.bitmap.data });
    if (typeof result?.then === "function") throw new TypeError("Rendered plane callbacks must be synchronous.");
}

const scalarPlaneTypes = Object.freeze({ uint8:Uint8Array,uint16:Uint16Array,int16:Int16Array,single:Float32Array,double:Float64Array });

const scalarCodeRanges = new Map([[Uint8Array,[0,255]],[Uint16Array,[0,65535]],[Int16Array,[-32768,32767]]]);

function validateScalarEncoding(encoding, Type) {
    if (encoding === undefined) return;
    const range = Type === undefined ? [-32768,65535] : scalarCodeRanges.get(Type);
    if (!encoding || typeof encoding !== "object" || !range ||
        !Number.isFinite(encoding.scale) || !Number.isFinite(encoding.offset)) {
        throw new TypeError("Affine encoding requires integer samples and finite scale and offset.");
    }
    const { scale,offset,missingCode } = encoding;
    if (missingCode !== undefined &&
        (!Number.isInteger(missingCode) || missingCode < range[0] || missingCode > range[1])) {
        throw new RangeError("The missing code must fit the plane's integer sample type.");
    }
    return Object.freeze({ scale,offset,missingCode });
}

function sameScalarEncoding(a,b) {
    return a === undefined || b === undefined ? a === b :
        Boolean(a && b && a.scale === b.scale && a.offset === b.offset && a.missingCode === b.missingCode);
}

// Read one sample in data units without allocating an expanded plane.
function scalarSampleValue(code, encoding) {
    if (!encoding) return code;
    return code === encoding.missingCode ? NaN : encoding.offset + encoding.scale*code;
}

// Decode the row-major little-endian samples used by the uihtml bridge.
function scalarPlaneSamples(samples, sampleType, count) {
    const types = scalarPlaneTypes;
    const allowed = Object.values(types);
    if (allowed.some(type => samples instanceof type) && samples.length === count) return samples;
    if (typeof samples !== "string" || !Object.hasOwn(types,sampleType)) {
        throw new TypeError("Supply a matching typed array or a base64 scalar plane with a supported sample type.");
    }
    const type = types[sampleType];
    const bytes = typeof Uint8Array.fromBase64 === "function"
        ? Uint8Array.fromBase64(samples)
        : Uint8Array.from(atob(samples),value => value.charCodeAt(0));
    const stride = type.BYTES_PER_ELEMENT;
    if (bytes.length !== count*stride) throw new RangeError("Scalar plane samples do not match the source dimensions.");
    // Typed arrays use native byte order. Swap on a big-endian host.
    if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1 && stride > 1) {
        for (let start=0; start<bytes.length; start+=stride) bytes.subarray(start,start+stride).reverse();
    }
    return new type(bytes.buffer);
}

function validateScalarLimits(limits) {
    if (limits?.length !== 2 || !Number.isFinite(limits[0]) || !Number.isFinite(limits[1]) ||
        !(limits[1] > limits[0]) || !Number.isFinite(limits[1]-limits[0])) {
        throw new RangeError("Scalar display limits must be finite and increasing.");
    }
}

// Pack the LUT once so recoloring only needs one write per pixel.
function scalarDisplayColors(lut) {
    const entries = lut ?? Array.from({ length:256 },(_,i) => [i/255,i/255,i/255]);
    if (!Array.isArray(entries) || entries.length < 2 || entries.some(rgb =>
        !Array.isArray(rgb) || rgb.length !== 3 || rgb.some(value => !Number.isFinite(value) || value < 0 || value > 1))) {
        throw new RangeError("A scalar LUT must contain at least two RGB rows with values from 0 to 1.");
    }
    const rgba = new Uint8ClampedArray(4*entries.length);
    const css = entries.map((entry,i) => {
        const rgb = entry.map(value => Math.round(255*value));
        rgba.set([...rgb,255],4*i);
        return `rgb(${rgb.join(",")})`;
    });
    return { packed:new Uint32Array(rgba.buffer), css };
}

function paintScalarPlane(plane, limits, colors) {
    const [low,high] = limits;
    const table = colors.packed;
    const last = table.length-1;
    const span = high-low;
    // Opaque black in native byte order for nonfinite input samples.
    const black = new Uint32Array(Uint8Array.of(0,0,0,255).buffer)[0];
    const { samples,packed,encoding } = plane;
    for (let i=0; i<samples.length; i++) {
        const sample = scalarSampleValue(samples[i],encoding);
        packed[i] = !Number.isFinite(sample) ? black : sample <= low ? table[0]
            : sample >= high ? table[last] : table[Math.round(((sample-low)/span)*last)];
    }
    plane.context.putImageData(plane.bitmap,0,0);
}

function scalarColorbar(limits, colors) {
    return { limits:[...limits], colors:colors.css };
}

function validatePreviewCap(value) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
        throw new RangeError("A live preview cap must be a positive integer.");
    }
    return value;
}

function cappedPreviewSize(width,height,maxSide) {
    const ratio = Math.min(1,maxSide/Math.max(width,height));
    return [Math.max(1,Math.round(width*ratio)),Math.max(1,Math.round(height*ratio))];
}

// Pick the source pixel nearest each preview pixel center. Keep the sample
// type and any missing codes intact for the normal renderer to interpret.
function samplePreviewPlane(values,width,height,w,h) {
    const preview = new values.constructor(w*h);
    for (let y=0; y<h; y++) {
        const row = Math.floor((y+0.5)*height/h)*width;
        for (let x=0; x<w; x++) preview[y*w+x] = values[row+Math.floor((x+0.5)*width/w)];
    }
    return preview;
}

function validateDownsamplingFilter(filter) {
    if (!["area","gaussian"].includes(filter)) throw new RangeError(`Unknown downsampling filter: ${filter}`);
}

// Interpolate RGB at output pixel centers. Clamp to the outer source samples
// so upscaling never introduces a border from outside the image.
function bilinearResizeRGB(source, target) {
    const xStep = source.width/target.width;
    const yStep = source.height/target.height;
    const output = target.data;
    const input = source.data;
    let out = 0;

    for (let y=0; y<target.height; y++) {
        const sy = Math.max(0,Math.min(source.height-1,(y+0.5)*yStep-0.5));
        const y0 = Math.floor(sy);
        const top = y0*source.width*4;
        const bottom = Math.min(y0+1,source.height-1)*source.width*4;
        const fy = sy-y0;

        for (let x=0; x<target.width; x++) {
            const sx = Math.max(0,Math.min(source.width-1,(x+0.5)*xStep-0.5));
            const x0 = Math.floor(sx);
            const left = x0*4;
            const right = Math.min(x0+1,source.width-1)*4;
            const fx = sx-x0;

            for (let c=0; c<3; c++) {
                const upper = input[top+left+c]*(1-fx)+input[top+right+c]*fx;
                const lower = input[bottom+left+c]*(1-fx)+input[bottom+right+c]*fx;
                output[out++] = upper*(1-fy)+lower*fy;
            }
            output[out++] = 255;
        }
    }
}

// Build a normalized Gaussian footprint around each output pixel center.
// Widen it in source space as the reduction grows. An axis at 1:1 stays exact.
function gaussianDownsampleAxis(sourceSize, targetSize) {
    const reduction = sourceSize/targetSize;
    const sigma = 0.65*reduction;
    const radius = 3*sigma;
    return Array.from({length:targetSize},(_,i) => {
        if (reduction === 1) return { start:i,weights:[1] };
        const center = (i+0.5)*reduction-0.5;
        const start = Math.max(0,Math.ceil(center-radius));
        const end = Math.min(sourceSize-1,Math.floor(center+radius));
        const weights = new Float64Array(end-start+1);
        let total = 0;
        for (let j=0; j<weights.length; j++) {
            const distance = (start+j-center)/sigma;
            weights[j] = Math.exp(-0.5*distance*distance);
            total += weights[j];
        }
        for (let j=0; j<weights.length; j++) weights[j] /= total;
        return { start,weights };
    });
}

// Evaluate the separable low-pass filter at output pixel centers. Keep just
// the horizontal rows that the current vertical footprint can still use.
function gaussianDownsampleRGB(source,target,horizontal,vertical,{ rows,rowKeys,sum }) {
    const { data:input,width:sourceWidth } = source;
    const { data:output,width,height } = target;
    const stride = width*3;
    rowKeys.fill(-1);

    for (let y=0; y<height; y++) {
        const { start,weights } = vertical[y];
        sum.fill(0);
        for (let j=0; j<weights.length; j++) {
            const sy = start+j;
            const slot = sy%rows.length;
            const row = rows[slot];
            if (rowKeys[slot] !== sy) {
                for (let x=0; x<width; x++) {
                    const kernel = horizontal[x];
                    let r=0, g=0, b=0;
                    let index = (sy*sourceWidth+kernel.start)*4;
                    const xWeights = kernel.weights;
                    for (let k=0; k<xWeights.length; k++) {
                        const weight = xWeights[k];
                        r += weight*input[index];
                        g += weight*input[index+1];
                        b += weight*input[index+2];
                        index += 4;
                    }
                    row[3*x]=r; row[3*x+1]=g; row[3*x+2]=b;
                }
                rowKeys[slot] = sy;
            }
            const weight = weights[j];
            for (let i=0; i<stride; i++) sum[i] += weight*row[i];
        }
        for (let x=0; x<width; x++) {
            const i = (y*width+x)*4;
            output[i] = sum[3*x];
            output[i+1] = sum[3*x+1];
            output[i+2] = sum[3*x+2];
            output[i+3] = 255;
        }
    }
}

// Integrate the source pixel area covered by each output pixel. Filter one
// source row at a time so scratch storage is proportional to the output width.
function areaAverageRGB(source, target, scratch) {
    const { data:input,width:sourceWidth,height:sourceHeight } = source;
    const { data:output,width,height } = target;
    const dx = sourceWidth/width;
    const dy = sourceHeight/height;
    const stride = width*3;
    const row = scratch.subarray(0,stride);
    const sum = scratch.subarray(stride);
    let filteredY = -1;

    for (let y=0; y<height; y++) {
        const top = y*dy;
        const bottom = Math.min(sourceHeight,(y+1)*dy);
        sum.fill(0);
        for (let sy=Math.floor(top); sy<bottom; sy++) {
            if (sy !== filteredY) {
                for (let x=0; x<width; x++) {
                    const left = x*dx;
                    const right = Math.min(sourceWidth,(x+1)*dx);
                    let r=0, g=0, b=0;
                    for (let sx=Math.floor(left); sx<right; sx++) {
                        const weight = Math.min(right,sx+1)-Math.max(left,sx);
                        const i = (sy*sourceWidth+sx)*4;
                        r += weight*input[i];
                        g += weight*input[i+1];
                        b += weight*input[i+2];
                    }
                    row[3*x]=r; row[3*x+1]=g; row[3*x+2]=b;
                }
                filteredY = sy;
            }
            const weight = Math.min(bottom,sy+1)-Math.max(top,sy);
            for (let i=0; i<stride; i++) sum[i] += weight*row[i];
        }
        const area = dx*dy;
        for (let x=0; x<width; x++) {
            const i = (y*width+x)*4;
            output[i] = sum[3*x]/area;
            output[i+1] = sum[3*x+1]/area;
            output[i+2] = sum[3*x+2]/area;
            output[i+3] = 255;
        }
    }
}

// Share scrolling, edge shadows, and collapse layout between viewport and plot toolbars.
function addScrollableToolbar(toolbar, { signal, onToggle, onScroll }) {
    toolbar.classList.add("scrollable-toolbar");
    const tools = document.createElement("div");
    tools.className = "toolbar-tools";
    tools.append(...toolbar.children);
    const button = document.createElement("button");
    button.className = "viewport-icon-button toolbar-collapse";
    button.type = "button";
    const icon = document.createElement("span");
    button.append(icon);
    toolbar.append(button,tools);

    function setExpanded(expanded) {
        setHTMLIcon(icon,expanded ? "toolbar-collapse-toolbar" : "toolbar-expand-toolbar");
        tools.hidden = !expanded;
        const label = expanded ? "Collapse toolbar" : "Expand toolbar";
        button.title = label;
        button.setAttribute("aria-label",label);
        button.setAttribute("aria-expanded",expanded);
    }

    function refresh() {
        if (signal.aborted) return;
        const visible = !tools.hidden && tools.clientWidth > 0;
        const more = visible && tools.scrollWidth-tools.clientWidth-tools.scrollLeft > 1;
        const scrolled = visible && tools.scrollLeft > 1;
        toolbar.toggleAttribute("data-tools-overflow",more);
        toolbar.toggleAttribute("data-tools-scrolled",scrolled);
        if (more) {
            const inset = toolbar.clientWidth-tools.offsetLeft-tools.clientWidth;
            toolbar.style.setProperty("--toolstrip-shadow-inset",`${inset}px`);
        }
        if (scrolled) toolbar.style.setProperty("--toolstrip-start-inset",`${tools.offsetLeft}px`);
    }

    function setOverlay(overlay) {
        if (toolbar.classList.contains("is-overlay") !== overlay) {
            toolbar.classList.toggle("is-overlay",overlay);
            if (overlay) toolbar.append(button);
            else toolbar.prepend(button);
        }
        refresh();
    }

    button.addEventListener("click",() => {
        setExpanded(tools.hidden);
        onToggle?.();
        refresh();
    },{ signal });
    tools.addEventListener("scroll",() => {
        onScroll?.();
        refresh();
    },{ passive:true,signal });
    tools.addEventListener("wheel",event => {
        if (event.deltaX || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const previous = tools.scrollLeft;
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? tools.clientWidth : 1;
        tools.scrollLeft += event.deltaY*unit;
        if (tools.scrollLeft !== previous) event.preventDefault();
    },{ signal });
    const observer = new ResizeObserver(refresh);
    observer.observe(tools);
    signal.addEventListener("abort",() => observer.disconnect(),{ once:true });
    setExpanded(true);
    return { tools,setOverlay,refresh };
}


// Place a catalog symbol in a decorative icon slot. The surrounding control owns its label.
function setHTMLIcon(slot, name) {
    const namespace = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(namespace,"svg");
    const use = document.createElementNS(namespace,"use");
    use.setAttribute("href",`#html-icon-${name}`);
    svg.append(use);
    slot.dataset.icon = name;
    slot.setAttribute("aria-hidden","true");
    slot.replaceChildren(svg);
}
