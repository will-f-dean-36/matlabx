function fig = plotViewerDemo(options)
%PLOTVIEWERDEMO Explore interactive HTML plots in a MATLAB figure.
%   FIG = PLOTVIEWERDEMO() opens a plot workspace with generated histogram,
%   polar histogram, scatter, and violin/swarm examples. Choose a plot type
%   in each pane and edit its appearance or regenerate its data from the
%   right sidebar. Use the toolbar to copy or export a plot.
%   Theme accepts a MATLABX theme, registry ID, or theme override struct.

% matlabx - MATLAB utilities for app building, image display, and analysis.
% Copyright (C) 2026 William Dean
%
% This program is free software; you can redistribute it and/or modify it
% under the terms of the GNU General Public License as published by the Free
% Software Foundation; either version 2 of the License, or (at your option)
% any later version.
%
% This program is distributed in the hope that it will be useful, but WITHOUT
% ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
% FOR A PARTICULAR PURPOSE. See the GNU General Public License for more
% details.
%
% You should have received a copy of the GNU General Public License along
% with this program. If not, see <https://www.gnu.org/licenses/>.

    arguments
        options.Theme = []
    end

    % Open a native window with a standalone plot workspace.
    fig = uifigure(Name="HTML Plot Viewer",Position=[100 100 1220 780]);
    movegui(fig,"center");
    layout = uigridlayout(fig,[1 1],Padding=[0 0 0 0]);
    theme = [];
    if ~isempty(options.Theme)
        theme = matlabx.ui.themes.resolve(fig,options.Theme);
        matlabx.ui.themes.applyWindow(fig,theme);
    end

    % Send the registry palettes alongside the plot controls and data generators.
    colorScheme = string(fig.Theme.BaseColorStyle);
    startup = struct('ColorScheme',colorScheme);
    if ~isempty(theme)
        startup = matlabx.ui.html.themeData(theme);
    end
    choices = struct('ID',"startup",'Name',"Startup appearance",'Appearance',startup);
    for preset = matlabx.ui.themes.Registry.catalog()
        choices(end+1) = struct('ID',preset.ID,'Name',preset.Name, ... %#ok<AGROW>
            'Appearance',matlabx.ui.html.themeData(preset));
    end

    folder = fileparts(mfilename('fullpath'));
    markup = string(fileread(fullfile(folder,'plotViewer.html')));
    scripts = ["const plotViewerThemes = " + string(jsonencode(choices)) + ";", ...
        string(fileread(fullfile(folder,'plotViewerData.js'))), ...
        string(fileread(fullfile(folder,'plotViewerPlots.js'))), ...
        string(fileread(fullfile(folder,'plotViewer.js')))];
    source = matlabx.ui.html.document(markup,Scripts=scripts,IncludePlotly=true, ...
        ColorScheme=colorScheme,Theme=theme);
    uihtml(layout,HTMLSource=source,HTMLEventReceivedFcn=@handleEvent);

    function handleEvent(component,event)
    %HANDLEEVENT Route plot export and selection events back to MATLAB.
        switch string(event.HTMLEventName)
            case "svgOutput"
                try
                    matlabx.ui.html.outputGraphic(event.HTMLEventData,Owner=fig);
                catch exception
                    uialert(fig,exception.message,"Graphic Output Failed");
                end
            case "plotSelection"
                selection = event.HTMLEventData;
                setappdata(component,'PlotSelection',selection.indices);
                setappdata(component,'PlotSelectionPane',selection.pane);
        end
    end
end
