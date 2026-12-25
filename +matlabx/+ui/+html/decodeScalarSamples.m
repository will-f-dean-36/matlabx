function values = decodeScalarSamples(codes,encoding)
%DECODESCALARSAMPLES Interpret affine-encoded samples in original data units.
%
%   values = matlabx.ui.html.decodeScalarSamples(codes, encoding)
%
% Inputs
%   codes    - uint8, uint16, or int16 codes chosen by the app.
%   encoding - Struct with finite scale and offset, and optional missingCode.
%
% Output
%   values   - Double array with the shape of codes. Missing codes are NaN.
%
% Example
%   values = matlabx.ui.html.decodeScalarSamples(uint16([0 4 65535]), ...
%       struct('scale',.5,'offset',10,'missingCode',65535));
%   % values is [10 12 NaN].
%
%   See also MATLABX.UI.HTML.ENCODESCALARPLANE, MATLABX.UI.HTML.IMAGE5DSAMPLES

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
        codes {mustBeReal}
        encoding (1,1) struct
    end

    % Use the same affine formula and missing-value convention as the browser.
    encoding = validateScalarEncoding(encoding,class(codes));
    values = encoding.offset + encoding.scale.*double(codes);

    if isfield(encoding,'missingCode')
        values(codes == encoding.missingCode) = NaN;
    end
end
