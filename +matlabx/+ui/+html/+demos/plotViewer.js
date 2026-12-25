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

function setup(htmlComponent) {
    const views = document.querySelector("#views");
    const template = document.querySelector("#pane-template");
    const plots = setupDemoPlots(htmlComponent);
    const defaults = ["histogram","polar","scatter","violin","histogram","polar","scatter","violin"];
    const panes = defaults.map((mode,index) => {
        const node = template.content.firstElementChild.cloneNode(true);
        const select = node.querySelector("[data-content]");
        const plot = plots.createPlot(node.querySelector(".plot-view"),index+1);
        select.value = mode;
        select.setAttribute("aria-label",`Pane ${index+1} plot type`);
        createHTMLDropdown(select,select.getAttribute("aria-label"));
        select.addEventListener("change",() => plot.setMode(select.value));
        node.hidden = index > 0;
        views.append(node);
        plot.setMode(mode);
        return { node,plot };
    });

    for (const icon of document.querySelectorAll(".rail [data-icon]")) {
        setHTMLIcon(icon,icon.dataset.icon);
    }

    const themes = new Map(plotViewerThemes.map(theme => [`theme:${theme.ID}`,theme]));
    const shell = createAppShell(document,panes.map(pane => pane.node),{
        menuBar:{
            menus:[{ id:"settings",label:"Settings",items:[
                { id:"themes",label:"Themes",items:[...themes].map(([id,theme]) => ({
                    id,label:theme.Name,checked:theme.ID === "startup"
                })) }
            ] }],
            onCommand(id) {
                const theme = themes.get(id);
                if (!theme) return;
                applyHTMLTheme(document.documentElement,theme.Appearance);
                for (const item of themes.keys()) shell.menuBar.setItem(item,{checked:item === id});
                panes.filter(pane => !pane.node.hidden).forEach(pane => pane.plot.request());
            }
        },
        onLayoutChange({visible}) {
            visible.forEach(id => panes[id-1].plot.request());
        }
    });
    shell.setLayout("single");
}
