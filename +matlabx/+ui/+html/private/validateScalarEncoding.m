function encoding = validateScalarEncoding(encoding,sampleType)
%VALIDATESCALARENCODING Validate metadata for the integer transport class.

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

    sampleType = string(sampleType);
    mustBeMember(sampleType,["uint8","uint16","int16"]);
    validateattributes(encoding.scale,{'numeric'},{'scalar','real','finite'});
    validateattributes(encoding.offset,{'numeric'},{'scalar','real','finite'});

    % Return only the fields used by the transport, as plain JSON numbers.
    normalized = struct('scale',double(encoding.scale),'offset',double(encoding.offset));
    if isfield(encoding,'missingCode')
        validateattributes(encoding.missingCode,{'numeric'},{'scalar','real','finite','integer', ...
            '>=',double(intmin(sampleType)),'<=',double(intmax(sampleType))});
        normalized.missingCode = double(encoding.missingCode);
    end
    encoding = normalized;
end
