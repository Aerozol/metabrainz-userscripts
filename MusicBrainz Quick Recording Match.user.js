// ==UserScript==
// @name        MusicBrainz Quick Recording Match
// @namespace   https://github.com/Aerozol/metabrainz-userscripts
// @description Auto-select recording matches (first recommended, first search result, by ISRC, or from another release) in the release editor Recordings tab.
// @version     6
// @downloadURL https://raw.githubusercontent.com/Aerozol/metabrainz-userscripts/master/MusicBrainz%20Quick%20Recording%20Match.user.js
// @updateURL   https://raw.githubusercontent.com/Aerozol/metabrainz-userscripts/master/MusicBrainz%20Quick%20Recording%20Match.user.js
// @license     MIT
// @author      Google Gemini
// @match       *://*.musicbrainz.org/release/*/edit*
// @match       *://*.musicbrainz.org/release/add*
// @grant       GM_getValue
// @grant       GM_setValue
// @run-at      document-idle
// ==/UserScript==

(function() {
    'use strict';

    let isCancelled = false;
    let currentIndex = 0;
    let editButtons;
    let mainButtons;
    let currentTrackRow = null;
    let activeRetryTimer = null;
    let ignoredConfidenceLevel = GM_getValue('ignoredConfidenceLevel', 'none');
    let matchingMethod = GM_getValue('matchingMethod', 'suggested');

    // Staged preview state for "Copy from release" (indexed by track row index)
    let stagedRecordings = [];
    let isPreviewActive = false;
    let shiftPromptSlot = null;
    let shiftPromptTimer = null;

    const confidenceColors = {
        'yellow': '#fff176',
        'orange': '#ffc778',
        'dark-orange': '#ffb74d',
        'red': '#d32f2f'
    };

    function formatMsToLength(ms) {
        if (typeof ms !== 'number' || isNaN(ms) || ms <= 0) return '';
        const totalSec = Math.round(ms / 1000);
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    }

    function formatArtistCredit(artistCredit) {
        if (!Array.isArray(artistCredit)) return '';
        return artistCredit.map(ac => (ac.name || ac.artist?.name || '') + (ac.joinphrase || '')).join('');
    }

    function parseLengthToMs(lengthText) {
        const match = lengthText.match(/(\d+):(\d+)/);
        if (match) {
            const minutes = parseInt(match[1]);
            const seconds = parseInt(match[2]);
            return (minutes * 60 + seconds) * 1000;
        }
        return null;
    }

    /**
     * Determines the confidence level of a track match.
     * @param {HTMLElement} trackRow The <tr> element of the track.
     * @returns {string|null} The confidence level as a string ('yellow', 'orange', 'dark-orange', 'red'), or null if no differences.
     */
    function getConfidenceLevel(trackRow) {
        const artistRow = trackRow.nextElementSibling;
        const nameCells = trackRow.querySelectorAll('td.name');
        const trackTitleCell = nameCells[0];
        const recordingTitleCell = nameCells[1];
        const trackLengthCell = trackRow.querySelector('td.length');
        const recordingLengthCell = trackRow.querySelector('td.length[data-bind*="recording().formattedLength"]');
        const trackArtistCell = artistRow?.querySelector('td[colspan="2"]:first-of-type > span');
        const recordingArtistCell = artistRow?.querySelector('td[colspan="2"]:last-of-type > span');

        const trackTitle = trackTitleCell?.querySelector('bdi')?.textContent.trim().toLowerCase();
        const recordingTitle = recordingTitleCell?.querySelector('bdi')?.textContent.trim().toLowerCase();
        const trackArtists = trackArtistCell?.textContent.trim().toLowerCase();
        const recordingArtists = recordingArtistCell?.textContent.trim().toLowerCase();

        if (!recordingTitle) return null;

        let lengthDiff = 0;
        if (trackLengthCell && recordingLengthCell) {
            const trackLengthMs = parseLengthToMs(trackLengthCell.textContent.trim());
            const recordingLengthMs = parseLengthToMs(recordingLengthCell.textContent.trim());
            if (trackLengthMs !== null && recordingLengthMs !== null) {
                lengthDiff = Math.abs(trackLengthMs - recordingLengthMs);
            }
        }

        const differences = [];
        if (recordingTitle && trackTitle && trackTitle !== recordingTitle) {
            differences.push('Title');
        }
        if (recordingArtists && trackArtists && trackArtists !== recordingArtists) {
            differences.push('Artist');
        }
        if (lengthDiff > 0) {
            differences.push(`Length (${Math.floor(lengthDiff / 1000)}s)`);
        }

        if (differences.length >= 3 && lengthDiff > 10000) {
            return 'red';
        } else if (lengthDiff > 15000) {
            return 'dark-orange';
        } else if (differences.length >= 2 && lengthDiff <= 15000) {
            return 'orange';
        } else if (differences.length === 1 || lengthDiff > 3000) {
            return 'yellow';
        }

        return null;
    }

    function getCandidateDetails(trackRow, candidate) {
        const artistRow = trackRow.nextElementSibling;
        const nameCells = trackRow.querySelectorAll('td.name');
        const trackTitleCell = nameCells[0];
        const trackLengthCell = trackRow.querySelector('td.length');
        const trackArtistCell = artistRow?.querySelector('td[colspan="2"]:first-of-type > span');

        const trackTitle = trackTitleCell?.querySelector('bdi')?.textContent.trim().toLowerCase();
        const trackArtists = trackArtistCell?.textContent.trim().toLowerCase();

        const candidateTitle = candidate.name?.trim().toLowerCase();
        const candidateArtists = candidate.artist?.trim().toLowerCase();

        let lengthDiff = 0;
        if (trackLengthCell && candidate.length) {
            const trackLengthMs = parseLengthToMs(trackLengthCell.textContent.trim());
            const candidateLengthMs = parseLengthToMs(candidate.length);
            if (trackLengthMs !== null && candidateLengthMs !== null) {
                lengthDiff = Math.abs(trackLengthMs - candidateLengthMs);
            }
        }

        const differences = [];
        if (candidateTitle && trackTitle && trackTitle !== candidateTitle) {
            differences.push('Title');
        }
        if (candidateArtists && trackArtists && trackArtists !== candidateArtists) {
            differences.push('Artist');
        }
        if (lengthDiff > 0) {
            differences.push(`Length (${Math.floor(lengthDiff / 1000)}s)`);
        }

        let confidence = null;
        if (differences.length >= 3 && lengthDiff > 10000) {
            confidence = 'red';
        } else if (lengthDiff > 15000) {
            confidence = 'dark-orange';
        } else if (differences.length >= 2 && lengthDiff <= 15000) {
            confidence = 'orange';
        } else if (differences.length === 1 || lengthDiff > 3000) {
            confidence = 'yellow';
        }

        return { confidence, differences };
    }

    function getCandidateConfidence(trackRow, candidate) {
        return getCandidateDetails(trackRow, candidate).confidence;
    }

    /**
     * Checks for differences and highlights the edit button for a single track row.
     * @param {HTMLElement} trackRow The <tr> element of the track to check.
     */
    function highlightSingleTrack(trackRow) {
        if (!trackRow) return;
        const editButton = trackRow.querySelector('.edit-track-recording');
        if (!editButton) return;

        editButton.style.backgroundColor = '';
        editButton.title = '';

        const isUnlinked = trackRow.querySelector('.edit-track-recording.negative') !== null;
        if (isUnlinked) {
            return;
        }

        const confidence = getConfidenceLevel(trackRow);
        if (confidence) {
            const differences = [];
            const artistRow = trackRow.nextElementSibling;
            const nameCells = trackRow.querySelectorAll('td.name');
            const trackTitleCell = nameCells[0];
            const recordingTitleCell = nameCells[1];
            const trackArtistCell = artistRow?.querySelector('td[colspan="2"]:first-of-type > span');
            const recordingArtistCell = artistRow?.querySelector('td[colspan="2"]:last-of-type > span');

            const trackTitle = trackTitleCell?.querySelector('bdi')?.textContent.trim().toLowerCase();
            const recordingTitle = recordingTitleCell?.querySelector('bdi')?.textContent.trim().toLowerCase();
            const trackArtists = trackArtistCell?.textContent.trim().toLowerCase();
            const recordingArtists = recordingArtistCell?.textContent.trim().toLowerCase();

            let lengthDiff = 0;
            const trackLengthCell = trackRow.querySelector('td.length');
            const recordingLengthCell = trackRow.querySelector('td.length[data-bind*="recording().formattedLength"]');
            if (trackLengthCell && recordingLengthCell) {
                const trackLengthMs = parseLengthToMs(trackLengthCell.textContent.trim());
                const recordingLengthMs = parseLengthToMs(recordingLengthCell.textContent.trim());
                if (trackLengthMs !== null && recordingLengthMs !== null) {
                    lengthDiff = Math.abs(trackLengthMs - recordingLengthMs);
                }
            }

            if (recordingTitle && trackTitle && trackTitle !== recordingTitle) {
                differences.push('Title');
            }
            if (recordingArtists && trackArtists && trackArtists !== recordingArtists) {
                differences.push('Artist');
            }
            if (lengthDiff > 0) {
                differences.push(`Length (${Math.floor(lengthDiff / 1000)}s)`);
            }
            const tooltipText = differences.length > 0 ? differences.join(', ') + ' difference' : '';

            editButton.style.backgroundColor = confidenceColors[confidence];
            editButton.title = tooltipText;
        }
    }

    function highlightAllDifferences() {
        console.log("MusicBrainz Quick Tools: Starting difference highlighting for all tracks.");
        const trackRows = document.querySelectorAll('#track-recording-assignation tr.track');
        trackRows.forEach(highlightSingleTrack);
    }

    function setInputValue(element, value) {
        let ok = false;
        try {
            element.focus();
            element.setSelectionRange(0, element.value.length);
            ok = value ? document.execCommand('insertText', false, value)
                       : document.execCommand('delete', false, null);
            if (ok && element.value !== value) ok = false;
        } catch (e) { ok = false; }
        if (!ok) {
            const isTextArea = element instanceof window.HTMLTextAreaElement;
            const prototype = isTextArea ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
            if (descriptor && descriptor.set) {
                descriptor.set.call(element, value);
            } else {
                element.value = value;
            }
            element.dispatchEvent(new Event('input', { bubbles: true }));
        }
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', bubbles: true }));
    }

    function triggerRecordingLookup(inputElement, recordingMbid) {
        const recordingUrl = `${window.location.origin}/recording/${recordingMbid}`;
        setInputValue(inputElement, recordingUrl);
    }

    function closeRecordingBubble() {
        const closeButton = document.querySelector(
            '#recording-assoc-bubble button[data-click="hide"], ' +
            '#recording-assoc-bubble button[data-click="close"], ' +
            '#recording-assoc-bubble button.positive'
        );
        if (closeButton) closeButton.click();
    }

    function extractMbid(input) {
        if (!input) return null;
        const match = input.trim().match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        return match ? match[0].toLowerCase() : null;
    }

    function showStatusPill(text, bgColor = '#333') {
        let badge = document.getElementById('quick-tools-retry-status');
        const cancelBtn = document.getElementById('quick-tools-cancel-button');
        const rightOffset = cancelBtn ? `${cancelBtn.offsetWidth + 30}px` : '125px';

        if (!badge) {
            badge = document.createElement('div');
            badge.id = 'quick-tools-retry-status';
            badge.style.cssText = `
                position: fixed;
                bottom: 20px;
                right: ${rightOffset};
                padding: 10px 16px;
                font-size: 16px;
                background-color: ${bgColor};
                color: white;
                border: none;
                border-radius: 5px;
                z-index: 1000;
                box-shadow: 0 2px 6px rgba(0,0,0,0.2);
                user-select: none;
            `;
            document.body.appendChild(badge);
        } else {
            badge.style.right = rightOffset;
            badge.style.backgroundColor = bgColor;
        }
        badge.textContent = text;
    }

    function hideStatusPill() {
        if (activeRetryTimer) {
            clearInterval(activeRetryTimer);
            activeRetryTimer = null;
        }
        const badge = document.getElementById('quick-tools-retry-status');
        if (badge) {
            badge.remove();
        }
    }

    function waitWithCountdown(delayMs, statusCode, attempt, maxAttempts) {
        return new Promise((resolve, reject) => {
            const deadline = Date.now() + delayMs;

            const updateLabel = () => {
                if (isCancelled) {
                    hideStatusPill();
                    reject(new Error('Cancelled by user'));
                    return;
                }
                const remainingSec = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
                showStatusPill(`MB ${statusCode} — Retrying in ${remainingSec}s (attempt ${attempt}/${maxAttempts})...`, '#f57c00');
            };

            updateLabel();
            activeRetryTimer = setInterval(() => {
                if (isCancelled) {
                    hideStatusPill();
                    reject(new Error('Cancelled by user'));
                    return;
                }
                if (Date.now() >= deadline) {
                    clearInterval(activeRetryTimer);
                    activeRetryTimer = null;
                    showStatusPill(`Retrying request (attempt ${attempt}/${maxAttempts})...`, '#f57c00');
                    resolve();
                } else {
                    updateLabel();
                }
            }, 250);
        });
    }

    async function fetchReleaseRecordingsFromHtml(releaseMbid) {
        const htmlUrl = `${window.location.origin}/release/${releaseMbid}`;
        const response = await fetch(htmlUrl, {
            headers: { 'Accept': 'text/html' }
        });
        if (!response.ok) {
            throw new Error(`Release page returned HTTP ${response.status}`);
        }
        const htmlText = await response.text();
        const doc = new DOMParser().parseFromString(htmlText, 'text/html');
        const trackRows = doc.querySelectorAll('#content table.tbl tbody tr');
        const recordings = [];
        trackRows.forEach(row => {
            const recLink = row.querySelector('a[href*="/recording/"]');
            if (!recLink) return;
            const mbid = extractMbid(recLink.getAttribute('href'));
            if (!mbid) return;

            const name = recLink.textContent.trim();
            const cells = Array.from(row.querySelectorAll('td'));
            let length = '';
            for (let i = cells.length - 1; i >= 0; i--) {
                const txt = cells[i].textContent.trim();
                if (/^\d+:\d{2}$/.test(txt)) {
                    length = txt;
                    break;
                }
            }

            let artist = '';
            const titleCell = recLink.closest('td');
            const artistCell = row.querySelector('td:nth-child(4) a[href*="/artist/"]') ? row.querySelector('td:nth-child(4)') : titleCell;
            if (artistCell) {
                const artistLinks = Array.from(artistCell.querySelectorAll('a[href*="/artist/"]'));
                if (artistLinks.length > 0) {
                    artist = artistLinks.map(a => a.textContent.trim()).join(', ');
                }
            }

            recordings.push({ mbid, name, artist, length });
        });
        return recordings;
    }

    async function fetchReleaseRecordings(releaseMbid) {
        const apiUrl = `${window.location.origin}/ws/2/release/${releaseMbid}?inc=recordings+artist-credits&fmt=json`;
        const maxAttempts = 5;
        let baseDelayMs = 2000;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (isCancelled) {
                throw new Error('Cancelled by user');
            }

            showStatusPill('Fetching source release...', '#1976d2');

            const response = await fetch(apiUrl, {
                headers: { 'Accept': 'application/json' }
            });

            if (response.ok) {
                const data = await response.json();
                const recordings = [];
                if (Array.isArray(data.media)) {
                    for (const medium of data.media) {
                        if (Array.isArray(medium.tracks)) {
                            for (const track of medium.tracks) {
                                const rec = track.recording;
                                if (rec) {
                                    recordings.push({
                                        mbid: rec.id,
                                        name: rec.title || track.title || '',
                                        artist: formatArtistCredit(rec['artist-credit'] || track['artist-credit']),
                                        length: formatMsToLength(rec.length || track.length)
                                    });
                                } else {
                                    recordings.push(null);
                                }
                            }
                        }
                    }
                }
                return recordings;
            }

            const isTransient = response.status === 503 || response.status === 429 || response.status === 502 || response.status === 504;
            if (!isTransient) {
                hideStatusPill();
                throw new Error(`MusicBrainz API returned HTTP ${response.status}`);
            }

            try {
                showStatusPill(`API ${response.status} — trying release page fallback...`, '#f57c00');
                console.log(`MusicBrainz Quick Tools: API returned HTTP ${response.status}; trying release HTML page fallback...`);
                const htmlRecordings = await fetchReleaseRecordingsFromHtml(releaseMbid);
                if (htmlRecordings.length > 0) {
                    return htmlRecordings;
                }
            } catch (htmlErr) {
                console.warn("MusicBrainz Quick Tools: HTML fallback also unavailable:", htmlErr);
            }

            if (attempt === maxAttempts) {
                hideStatusPill();
                throw new Error(`MusicBrainz returned HTTP ${response.status} after ${maxAttempts} attempts`);
            }

            const retryAfterHeader = response.headers.get('Retry-After');
            const retryAfterSec = retryAfterHeader ? parseInt(retryAfterHeader, 10) : NaN;
            const jitterMs = Math.floor(Math.random() * 500);
            const delayMs = !isNaN(retryAfterSec) && retryAfterSec > 0
                ? Math.max(retryAfterSec * 1000, baseDelayMs)
                : baseDelayMs + jitterMs;

            console.warn(`MusicBrainz Quick Tools: HTTP ${response.status} fetching release. Waiting ${Math.round(delayMs / 1000)}s before retry ${attempt}/${maxAttempts}...`);
            await waitWithCountdown(delayMs, response.status, attempt, maxAttempts);
            baseDelayMs *= 2;
        }
    }

    function createButton(text, onClickHandler) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.className = 'musicbrainz-quick-tool-button';
        button.style.cssText = `
            font-size: 1em;
            padding: 4px 10px;
            cursor: pointer;
            background-color: #f8f8f8;
            border: 1px solid #ddd;
            border-radius: 4px;
            margin-right: 5px;
        `;
        button.onclick = onClickHandler;
        return button;
    }

    function createConfidenceDropdown() {
        const container = document.createElement('span');
        container.style.display = 'inline-flex';
        container.style.alignItems = 'center';

        const separator = document.createElement('span');
        separator.textContent = '|';
        separator.style.margin = '0 10px 0 5px';
        separator.style.color = '#ccc';
        container.appendChild(separator);

        const label = document.createElement('span');
        label.textContent = 'Ignore:';
        label.style.fontWeight = 'bold';
        label.style.marginRight = '5px';
        container.appendChild(label);

        const select = document.createElement('select');
        select.id = 'confidence-level-dropdown';
        select.style.cssText = `
            padding: 4px;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 1em;
        `;

        const options = {
            'none': 'Nothing',
            'yellow_and_above': 'Low confidence',
            'orange_and_above': 'Very low confidence',
            'red': 'Extremely low confidence',
        };

        for (const [value, text] of Object.entries(options)) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            select.appendChild(option);
        }

        select.addEventListener('change', (event) => {
            ignoredConfidenceLevel = event.target.value;
            GM_setValue('ignoredConfidenceLevel', ignoredConfidenceLevel);
            console.log(`Ignoring confidence level set to: ${ignoredConfidenceLevel}`);
        });

        select.value = ignoredConfidenceLevel;

        container.appendChild(select);
        return container;
    }

    function createMethodDropdown() {
        const container = document.createElement('span');
        container.style.display = 'inline-flex';
        container.style.alignItems = 'center';

        const separator = document.createElement('span');
        separator.textContent = '|';
        separator.style.margin = '0 10px 0 5px';
        separator.style.color = '#ccc';
        container.appendChild(separator);

        const label = document.createElement('span');
        label.textContent = 'Method:';
        label.style.fontWeight = 'bold';
        label.style.marginRight = '5px';
        container.appendChild(label);

        const select = document.createElement('select');
        select.id = 'matching-method-dropdown';
        select.style.cssText = `
            padding: 4px;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 1em;
        `;

        const options = {
            'suggested': 'First suggested recording',
            'search': 'First search result',
        };

        for (const [value, text] of Object.entries(options)) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = text;
            select.appendChild(option);
        }

        select.addEventListener('change', (event) => {
            matchingMethod = event.target.value;
            GM_setValue('matchingMethod', matchingMethod);
            console.log(`Matching method set to: ${matchingMethod}`);
        });

        select.value = matchingMethod;

        container.appendChild(select);
        return container;
    }

    function createReleaseCopyControls() {
        const container = document.createElement('p');
        container.style.marginTop = '8px';
        container.style.marginBottom = '1em';
        container.style.display = 'flex';
        container.style.alignItems = 'center';
        container.style.flexWrap = 'wrap';
        container.style.gap = '6px';

        const label = document.createElement('label');
        label.htmlFor = 'copy-release-mbid-input';
        label.textContent = 'Copy from release:';
        label.style.fontWeight = 'bold';

        const input = document.createElement('input');
        input.type = 'text';
        input.id = 'copy-release-mbid-input';
        input.placeholder = 'Paste MusicBrainz release URL or MBID...';
        input.style.cssText = `
            padding: 4px 8px;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 1em;
            width: 340px;
        `;

        const copyButton = createButton('Copy recordings', handleReleaseCopyClick);
        copyButton.id = 'copy-release-recordings-btn';

        const previewControls = document.createElement('span');
        previewControls.id = 'copy-preview-toolbar';
        previewControls.style.display = 'none';
        previewControls.style.alignItems = 'center';
        previewControls.style.gap = '5px';

        const sep = document.createElement('span');
        sep.textContent = '|';
        sep.style.color = '#ccc';
        sep.style.margin = '0 4px';

        const applyAllBtn = createButton('Apply all', applyAllPreviewRecordings);
        applyAllBtn.id = 'copy-preview-apply-all-btn';
        applyAllBtn.style.backgroundColor = '#4CAF50';
        applyAllBtn.style.color = 'white';
        applyAllBtn.style.borderColor = '#43A047';
        applyAllBtn.style.fontWeight = 'bold';

        const shiftUpBtn = createButton('▲ Shift up', () => shiftPreviewRecordings(-1));
        shiftUpBtn.title = 'Shift all previewed recordings up by 1 track';

        const shiftDownBtn = createButton('▼ Shift down', () => shiftPreviewRecordings(1));
        shiftDownBtn.title = 'Shift all previewed recordings down by 1 track';

        const clearBtn = createButton('Clear preview', clearPreviewColumn);

        previewControls.appendChild(sep);
        previewControls.appendChild(applyAllBtn);
        previewControls.appendChild(shiftUpBtn);
        previewControls.appendChild(shiftDownBtn);
        previewControls.appendChild(clearBtn);

        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                copyButton.click();
            }
        });

        container.appendChild(label);
        container.appendChild(input);
        container.appendChild(copyButton);
        container.appendChild(previewControls);
        return container;
    }

    function createButtonContainer() {
        const fieldset = document.createElement('fieldset');
        fieldset.className = 'quick-tools-fieldset';

        const legend = document.createElement('legend');
        legend.textContent = 'Quick tools';
        fieldset.appendChild(legend);

        const p1 = document.createElement('p');
        const autoLinkButton = createButton('Auto-link all tracks', startAutoLinking);
        const isrcButton = createButton('Match by ISRC', openIsrcModal);
        isrcButton.title = 'Requires companion script: MusicBrainz: Search by ISRC in release editor';
        const unlinkButton = createButton('Unlink all tracks', startUnlinking);
        p1.appendChild(autoLinkButton);
        p1.appendChild(isrcButton);
        p1.appendChild(unlinkButton);
        p1.appendChild(createConfidenceDropdown());
        p1.appendChild(createMethodDropdown());
        p1.appendChild(createStartAtDropdown());
        fieldset.appendChild(p1);

        fieldset.appendChild(createReleaseCopyControls());

        return fieldset;
    }

    function addQuickToolsButtons() {
        const targetDiv = document.querySelector('div[data-bind="affectsBubble: $root.recordingBubble"]');
        if (targetDiv && !document.querySelector('.quick-tools-fieldset')) {
            console.log("MusicBrainz Quick Tools Debug: Found target div, adding button container.");
            const buttonContainer = createButtonContainer();
            targetDiv.before(buttonContainer);
            return true;
        }
        return false;
    }

    function populateStartAtOptions(select) {
        const trackRows = document.querySelectorAll('#track-recording-assignation tr.track');
        if (select.options.length === trackRows.length && trackRows.length > 0) return;
        const previousValue = select.value;
        select.innerHTML = '';
        trackRows.forEach((trackRow, index) => {
            const option = document.createElement('option');
            const trackNumberElement = trackRow.querySelector('td.track.title');
            const trackNumber = trackNumberElement ? trackNumberElement.textContent.trim() : index + 1;
            option.value = index;
            option.textContent = `Track ${trackNumber}`;
            select.appendChild(option);
        });
        if (previousValue && select.querySelector(`option[value="${previousValue}"]`)) {
            select.value = previousValue;
        }
    }

    function createCancelButton() {
        if (document.getElementById('quick-tools-cancel-button')) return;
        const cancelButton = document.createElement('button');
        cancelButton.id = 'quick-tools-cancel-button';
        cancelButton.textContent = 'Cancel';
        cancelButton.style.cssText = `
            position: fixed;
            bottom: 20px;
            right: 20px;
            padding: 10px 20px;
            font-size: 16px;
            background-color: #d32f2f;
            color: white;
            border: none;
            border-radius: 5px;
            cursor: pointer;
            z-index: 1000;
            box-shadow: 0 2px 6px rgba(0,0,0,0.2);
        `;
        cancelButton.onclick = cancelProcess;
        document.body.appendChild(cancelButton);
    }

    function removeCancelButton() {
        hideStatusPill();
        const cancelButton = document.getElementById('quick-tools-cancel-button');
        if (cancelButton) {
            cancelButton.remove();
        }
    }

    function disableMainButtons() {
        mainButtons = document.querySelectorAll('.musicbrainz-quick-tool-button');
        mainButtons.forEach(button => {
            button.disabled = true;
            button.style.opacity = '0.5';
            button.style.cursor = 'not-allowed';
        });
        const inputs = document.querySelectorAll('#confidence-level-dropdown, #matching-method-dropdown, #start-at-dropdown, #copy-release-mbid-input');
        inputs.forEach(el => {
            if (el) el.disabled = true;
        });
    }

    function enableMainButtons() {
        if (mainButtons) {
            mainButtons.forEach(button => {
                button.disabled = false;
                button.style.opacity = '1';
                button.style.cursor = 'pointer';
            });
        }
        const inputs = document.querySelectorAll('#confidence-level-dropdown, #matching-method-dropdown, #start-at-dropdown, #copy-release-mbid-input');
        inputs.forEach(el => {
            if (el) el.disabled = false;
        });
    }

    function cancelProcess() {
        isCancelled = true;
        removeCancelButton();
        enableMainButtons();
        console.log("MusicBrainz Quick Tools: Process cancelled.");
    }

    function runProcess(handler) {
        isCancelled = false;
        const startAtDropdown = document.getElementById('start-at-dropdown');
        const startIndex = startAtDropdown ? parseInt(startAtDropdown.value) : 0;
        currentIndex = startIndex;
        editButtons = document.querySelectorAll('#recordings .edit-track-recording');
        if (editButtons.length === 0) {
            alert("No tracks found. Make sure you are on the 'Recordings' tab and have a tracklist.");
            return;
        }

        disableMainButtons();
        createCancelButton();
        handler();
    }

    function shouldIgnore(confidence) {
        if (ignoredConfidenceLevel === 'red' && confidence === 'red') {
            return true;
        }
        if (ignoredConfidenceLevel === 'orange_and_above' && ['orange', 'dark-orange', 'red'].includes(confidence)) {
            return true;
        }
        if (ignoredConfidenceLevel === 'yellow_and_above' && ['yellow', 'orange', 'dark-orange', 'red'].includes(confidence)) {
            return true;
        }
        return false;
    }

    function ensureBubbleOpenForTrack(editButton, bubbleAlreadyOpen, callback) {
        if (!bubbleAlreadyOpen) {
            editButton.click();
        }

        const interval = setInterval(() => {
            if (isCancelled) {
                clearInterval(interval);
                return;
            }
            const bubble = document.getElementById('recording-assoc-bubble');
            const input = bubble?.querySelector('input.name');
            const isVisible = bubble && bubble.offsetParent !== null && bubble.style.display !== 'none';

            if (isVisible && input) {
                clearInterval(interval);
                callback(input);
            }
        }, 20);
    }

    // --- Preview Column Rendering & Manipulation ---

    function clearShiftPrompt() {
        if (shiftPromptTimer) {
            clearTimeout(shiftPromptTimer);
            shiftPromptTimer = null;
        }
        shiftPromptSlot = null;
    }

    function clearPreviewColumn() {
        clearShiftPrompt();
        stagedRecordings = [];
        isPreviewActive = false;

        document.querySelectorAll('.qt-preview-header, .qt-preview-cell, .qt-preview-artist-spacer').forEach(el => el.remove());

        const toolbar = document.getElementById('copy-preview-toolbar');
        if (toolbar) toolbar.style.display = 'none';

        const copyButton = document.getElementById('copy-release-recordings-btn');
        if (copyButton) copyButton.style.backgroundColor = '#f8f8f8';
    }

    function updatePreviewToolbarCount() {
        const applyAllBtn = document.getElementById('copy-preview-apply-all-btn');
        if (!applyAllBtn) return;
        const count = stagedRecordings.filter(Boolean).length;
        applyAllBtn.textContent = `Apply all (${count})`;
        applyAllBtn.disabled = count === 0;
        applyAllBtn.style.opacity = count === 0 ? '0.5' : '1';
        applyAllBtn.style.cursor = count === 0 ? 'not-allowed' : 'pointer';
    }

    function shiftPreviewRecordings(delta) {
        clearShiftPrompt();
        const trackCount = document.querySelectorAll('#track-recording-assignation tr.track').length;
        if (trackCount === 0) return;

        const next = new Array(trackCount).fill(null);
        for (let i = 0; i < stagedRecordings.length; i++) {
            const targetIdx = i + delta;
            if (targetIdx >= 0 && targetIdx < trackCount) {
                next[targetIdx] = stagedRecordings[i];
            }
        }
        stagedRecordings = next;
        renderPreviewColumn();
    }

    function shiftRemainingUpFromSlot(slotIndex) {
        clearShiftPrompt();
        for (let i = slotIndex; i < stagedRecordings.length - 1; i++) {
            stagedRecordings[i] = stagedRecordings[i + 1];
        }
        if (stagedRecordings.length > 0) {
            stagedRecordings[stagedRecordings.length - 1] = null;
        }
        renderPreviewColumn();
    }

    function removePreviewSlot(slotIndex) {
        stagedRecordings[slotIndex] = null;
        clearShiftPrompt();

        const hasItemsBelow = stagedRecordings.slice(slotIndex + 1).some(Boolean);
        if (hasItemsBelow) {
            shiftPromptSlot = slotIndex;
            shiftPromptTimer = setTimeout(() => {
                shiftPromptSlot = null;
                shiftPromptTimer = null;
                renderPreviewColumn();
            }, 3000);
        }

        renderPreviewColumn();
    }

    function renderPreviewColumn() {
        const trackRows = Array.from(document.querySelectorAll('#track-recording-assignation tr.track'));
        if (trackRows.length === 0) return;

        isPreviewActive = true;
        const toolbar = document.getElementById('copy-preview-toolbar');
        if (toolbar) toolbar.style.display = 'inline-flex';
        updatePreviewToolbarCount();

        // Ensure header column exists on each disc table
        const tables = new Set(trackRows.map(r => r.closest('table')));
        tables.forEach(table => {
            if (!table) return;
            const headerRow = table.querySelector('thead tr') || table.querySelector('tr');
            if (headerRow && !headerRow.querySelector('.qt-preview-header')) {
                const th = document.createElement('th');
                th.className = 'qt-preview-header';
                th.textContent = 'copied recording';
                th.style.cssText = 'padding-left: 12px; text-align: left; min-width: 240px;';
                headerRow.appendChild(th);
            }
        });

        trackRows.forEach((trackRow, index) => {
            const artistRow = trackRow.nextElementSibling;
            if (artistRow && !artistRow.querySelector('.qt-preview-artist-spacer')) {
                const spacer = document.createElement('td');
                spacer.className = 'qt-preview-artist-spacer';
                artistRow.appendChild(spacer);
            }

            let cell = trackRow.querySelector('.qt-preview-cell');
            if (!cell) {
                cell = document.createElement('td');
                cell.className = 'qt-preview-cell';
                cell.style.cssText = 'padding: 4px 8px 4px 12px; vertical-align: middle; border-left: 1px solid #e0e0e0;';
                trackRow.appendChild(cell);
            }

            cell.innerHTML = '';
            cell.style.backgroundColor = '';
            cell.title = '';

            const rec = stagedRecordings[index];

            if (!rec) {
                if (shiftPromptSlot === index) {
                    const shiftBtn = document.createElement('button');
                    shiftBtn.type = 'button';
                    shiftBtn.textContent = '↑ Shift remaining up';
                    shiftBtn.style.cssText = `
                        font-size: 0.85em;
                        padding: 2px 8px;
                        cursor: pointer;
                        background-color: #e3f2fd;
                        color: #1565c0;
                        border: 1px solid #90caf9;
                        border-radius: 3px;
                    `;
                    shiftBtn.onclick = () => shiftRemainingUpFromSlot(index);
                    cell.appendChild(shiftBtn);
                } else {
                    const emptySpan = document.createElement('span');
                    emptySpan.textContent = '—';
                    emptySpan.style.color = '#aaa';
                    cell.appendChild(emptySpan);
                }
                return;
            }

            const { confidence, differences } = getCandidateDetails(trackRow, rec);
            if (confidence) {
                cell.style.backgroundColor = confidence === 'red' ? '#ffcdd2' : confidenceColors[confidence];
                cell.title = differences.join(', ') + ' difference';
            }

            const wrapper = document.createElement('div');
            wrapper.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 8px;';

            const infoDiv = document.createElement('div');
            infoDiv.style.cssText = 'line-height: 1.3;';

            const titleLine = document.createElement('div');
            const link = document.createElement('a');
            link.href = `${window.location.origin}/recording/${rec.mbid}`;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = rec.name || rec.mbid;
            titleLine.appendChild(link);

            if (rec.length) {
                const lenSpan = document.createElement('span');
                lenSpan.textContent = ` (${rec.length})`;
                lenSpan.style.color = '#666';
                titleLine.appendChild(lenSpan);
            }

            infoDiv.appendChild(titleLine);

            if (rec.artist) {
                const artistLine = document.createElement('div');
                artistLine.textContent = `by ${rec.artist}`;
                artistLine.style.cssText = 'font-size: 0.9em; color: #555;';
                infoDiv.appendChild(artistLine);
            }

            const actionsDiv = document.createElement('div');
            actionsDiv.style.cssText = 'display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;';

            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.textContent = '✓';
            confirmBtn.title = 'Apply this recording now';
            confirmBtn.style.cssText = `
                padding: 2px 7px;
                cursor: pointer;
                background-color: #e8f5e9;
                color: #2e7d32;
                border: 1px solid #a5d6a7;
                border-radius: 3px;
                font-weight: bold;
            `;
            confirmBtn.onclick = () => applySinglePreviewRecording(index);

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.textContent = '✕';
            removeBtn.title = 'Remove from preview';
            removeBtn.style.cssText = `
                padding: 2px 7px;
                cursor: pointer;
                background-color: #ffebee;
                color: #c62828;
                border: 1px solid #ef9a9a;
                border-radius: 3px;
                font-weight: bold;
            `;
            removeBtn.onclick = () => removePreviewSlot(index);

            actionsDiv.appendChild(confirmBtn);
            actionsDiv.appendChild(removeBtn);

            wrapper.appendChild(infoDiv);
            wrapper.appendChild(actionsDiv);
            cell.appendChild(wrapper);
        });
    }

    async function handleReleaseCopyClick() {
        const input = document.getElementById('copy-release-mbid-input');
        const copyButton = document.getElementById('copy-release-recordings-btn');
        const releaseMbid = extractMbid(input?.value);

        if (!releaseMbid) {
            alert("Please enter a valid MusicBrainz release URL or MBID.");
            return;
        }

        isCancelled = false;
        disableMainButtons();
        createCancelButton();
        if (copyButton) {
            copyButton.textContent = 'Fetching...';
            copyButton.style.backgroundColor = '#ebbba0';
        }

        try {
            const fetchedRecordings = await fetchReleaseRecordings(releaseMbid);
            hideStatusPill();
            removeCancelButton();
            enableMainButtons();

            if (copyButton) {
                copyButton.textContent = 'Copy recordings';
            }

            if (isCancelled) {
                if (copyButton) copyButton.style.backgroundColor = '#f8f8f8';
                return;
            }

            if (fetchedRecordings.length === 0) {
                alert("No tracks/recordings were found on the specified release.");
                if (copyButton) copyButton.style.backgroundColor = '#f8f8f8';
                return;
            }

            const trackRows = document.querySelectorAll('#track-recording-assignation tr.track');
            const startAtDropdown = document.getElementById('start-at-dropdown');
            const startIndex = startAtDropdown ? parseInt(startAtDropdown.value) : 0;

            clearShiftPrompt();
            stagedRecordings = new Array(trackRows.length).fill(null);
            for (let i = 0; i < fetchedRecordings.length && (startIndex + i) < trackRows.length; i++) {
                stagedRecordings[startIndex + i] = fetchedRecordings[i];
            }

            if (copyButton) copyButton.style.backgroundColor = '#bceba0';
            renderPreviewColumn();
        } catch (err) {
            hideStatusPill();
            removeCancelButton();
            enableMainButtons();
            if (copyButton) {
                copyButton.textContent = 'Copy recordings';
                copyButton.style.backgroundColor = '#f8f8f8';
            }
            if (!isCancelled) {
                console.error("MusicBrainz Quick Tools: Error fetching release:", err);
                alert(`Failed to fetch release data: ${err.message}`);
            }
        }
    }

    function applySinglePreviewRecording(trackIndex) {
        const rec = stagedRecordings[trackIndex];
        if (!rec) return;

        const allEditButtons = document.querySelectorAll('#recordings .edit-track-recording');
        const targetButton = allEditButtons[trackIndex];
        if (!targetButton) return;

        isCancelled = false;
        disableMainButtons();
        createCancelButton();
        showStatusPill(`Linking track ${trackIndex + 1}...`, '#1976d2');

        const trackRow = targetButton.closest('tr.track');

        // Always click targetButton so the bubble attaches to this specific track
        ensureBubbleOpenForTrack(targetButton, false, (searchInput) => {
            if (isCancelled) return;

            document.querySelectorAll('.ui-autocomplete .ui-menu-item').forEach(el => el.remove());
            triggerRecordingLookup(searchInput, rec.mbid);

            let clickedAutocomplete = false;
            let lookupAttempts = 1;
            let lastTriggerTime = Date.now();
            let retryBackoffMs = 2000;

            const confirmPoll = setInterval(() => {
                if (isCancelled) {
                    clearInterval(confirmPoll);
                    return;
                }

                const rowRecordingLink = trackRow?.querySelector(`a[href*="${rec.mbid}"]`);
                if (rowRecordingLink) {
                    clearInterval(confirmPoll);

                    searchInput.blur();
                    document.querySelectorAll('.ui-autocomplete').forEach(el => el.style.display = 'none');
                    closeRecordingBubble();

                    stagedRecordings[trackIndex] = null;
                    removeCancelButton();
                    enableMainButtons();
                    highlightSingleTrack(trackRow);

                    if (stagedRecordings.some(Boolean)) {
                        renderPreviewColumn();
                    } else {
                        clearPreviewColumn();
                    }
                    return;
                }

                if (!clickedAutocomplete) {
                    const visibleItems = Array.from(document.querySelectorAll('.ui-autocomplete .ui-menu-item a')).filter(a =>
                        a.offsetParent !== null &&
                        !a.textContent.includes('Switch back') &&
                        !a.textContent.includes('Add a new recording') &&
                        !a.textContent.includes('(No results)')
                    );
                    if (visibleItems.length > 0) {
                        clickedAutocomplete = true;
                        visibleItems[0].click();
                        return;
                    }
                }

                if (Date.now() - lastTriggerTime >= retryBackoffMs) {
                    lookupAttempts++;
                    lastTriggerTime = Date.now();
                    clickedAutocomplete = false;
                    showStatusPill(`Track ${trackIndex + 1} slow/503 — retrying lookup (attempt ${lookupAttempts})...`, '#f57c00');
                    triggerRecordingLookup(searchInput, rec.mbid);
                    retryBackoffMs = Math.min(retryBackoffMs * 2, 16000);
                }
            }, 30);
        });
    }

    function applyAllPreviewRecordings() {
        const itemsToApply = stagedRecordings.map((rec, idx) => ({ rec, idx })).filter(item => item.rec !== null);
        if (itemsToApply.length === 0) return;

        isCancelled = false;
        editButtons = document.querySelectorAll('#recordings .edit-track-recording');
        if (editButtons.length === 0) return;

        disableMainButtons();
        createCancelButton();

        const copyButton = document.getElementById('copy-release-recordings-btn');
        if (copyButton) copyButton.style.backgroundColor = '#ebbba0';

        let queuePos = 0;
        let bubbleOpenedByNext = false;

        function finishCopy() {
            if (copyButton) copyButton.style.backgroundColor = '#bceba0';
            removeCancelButton();
            enableMainButtons();
            highlightAllDifferences();
            if (!isCancelled) {
                clearPreviewColumn();
            }
        }

        function processNextQueueItem() {
            if (isCancelled || queuePos >= itemsToApply.length) {
                finishCopy();
                return;
            }

            const { rec, idx } = itemsToApply[queuePos];
            const currentButton = editButtons[idx];
            if (!currentButton) {
                queuePos++;
                bubbleOpenedByNext = false;
                processNextQueueItem();
                return;
            }

            showStatusPill(`Linking track ${idx + 1} (${queuePos + 1} / ${itemsToApply.length})...`, '#1976d2');

            const trackRow = currentButton.closest('tr.track');
            currentButton.scrollIntoView({ behavior: 'auto', block: 'center' });

            ensureBubbleOpenForTrack(currentButton, bubbleOpenedByNext, (searchInput) => {
                if (isCancelled) return;

                document.querySelectorAll('.ui-autocomplete .ui-menu-item').forEach(el => el.remove());
                triggerRecordingLookup(searchInput, rec.mbid);

                let clickedAutocomplete = false;
                let lookupAttempts = 1;
                let lastTriggerTime = Date.now();
                let retryBackoffMs = 2000;

                const confirmPoll = setInterval(() => {
                    if (isCancelled) {
                        clearInterval(confirmPoll);
                        return;
                    }

                    const rowRecordingLink = trackRow?.querySelector(`a[href*="${rec.mbid}"]`);
                    if (rowRecordingLink) {
                        clearInterval(confirmPoll);

                        const confidence = getConfidenceLevel(trackRow);
                        if (confidence && shouldIgnore(confidence)) {
                            const addNewRecordingButton = document.querySelector('#recording-assoc-bubble #add-new-recording');
                            if (addNewRecordingButton) addNewRecordingButton.click();
                        }

                        stagedRecordings[idx] = null;

                        searchInput.blur();
                        document.querySelectorAll('.ui-autocomplete').forEach(el => el.style.display = 'none');

                        const nextButton = document.querySelector('#recording-assoc-bubble button[data-click="nextTrack"]');
                        const nextItem = itemsToApply[queuePos + 1];
                        const isConsecutive = nextItem && nextItem.idx === idx + 1;

                        if (isConsecutive && nextButton) {
                            nextButton.click();
                            bubbleOpenedByNext = true;
                        } else {
                            closeRecordingBubble();
                            bubbleOpenedByNext = false;
                        }

                        queuePos++;
                        processNextQueueItem();
                        return;
                    }

                    if (!clickedAutocomplete) {
                        const visibleItems = Array.from(document.querySelectorAll('.ui-autocomplete .ui-menu-item a')).filter(a =>
                            a.offsetParent !== null &&
                            !a.textContent.includes('Switch back') &&
                            !a.textContent.includes('Add a new recording') &&
                            !a.textContent.includes('(No results)')
                        );
                        if (visibleItems.length > 0) {
                            clickedAutocomplete = true;
                            visibleItems[0].click();
                            return;
                        }
                    }

                    if (Date.now() - lastTriggerTime >= retryBackoffMs) {
                        lookupAttempts++;
                        lastTriggerTime = Date.now();
                        clickedAutocomplete = false;
                        showStatusPill(`Track ${idx + 1} slow/503 — retrying lookup (attempt ${lookupAttempts})...`, '#f57c00');
                        triggerRecordingLookup(searchInput, rec.mbid);
                        retryBackoffMs = Math.min(retryBackoffMs * 2, 16000);
                    }
                }, 30);
            });
        }

        processNextQueueItem();
    }

    function startAutoLinking() {
        const autoLinkButton = document.querySelector('.musicbrainz-quick-tool-button');
        autoLinkButton.style.backgroundColor = '#ebbba0';

        runProcess(() => {
            function processNextTrack() {
                if (isCancelled || currentIndex >= editButtons.length) {
                    autoLinkButton.style.backgroundColor = '#bceba0';
                    removeCancelButton();
                    enableMainButtons();
                    highlightAllDifferences();
                    return;
                }

                const currentButton = editButtons[currentIndex];
                const trackRow = currentButton.closest('tr.track');
                currentButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
                currentButton.click();

                setTimeout(() => {
                    const nextButton = document.querySelector('#recording-assoc-bubble button[data-click="nextTrack"]');

                    if (matchingMethod === 'suggested') {
                        let attempts = 0;
                        const maxAttempts = 30;

                        const pollSuggested = setInterval(() => {
                            const firstSuggested = document.querySelector('#recording-assoc-bubble input[data-change="recording"]');
                            const nextButton = document.querySelector('#recording-assoc-bubble button[data-click="nextTrack"]');

                            attempts++;

                            if (firstSuggested) {
                                clearInterval(pollSuggested);
                                firstSuggested.click();
                                console.log(`MusicBrainz Quick Tools: Selected suggested recording for track ${currentIndex + 1} after ${attempts * 100}ms.`);

                                setTimeout(() => {
                                    const confidence = getConfidenceLevel(trackRow);
                                    if (confidence && shouldIgnore(confidence)) {
                                        const addNewRecordingButton = document.querySelector('#recording-assoc-bubble #add-new-recording');
                                        if (addNewRecordingButton) addNewRecordingButton.click();
                                    }
                                    if (nextButton) nextButton.click();
                                    currentIndex++;
                                    processNextTrack();
                                }, 100);
                            } else if (attempts >= maxAttempts) {
                                clearInterval(pollSuggested);
                                console.log(`MusicBrainz Quick Tools: No suggested recordings found for track ${currentIndex + 1} after 3 seconds.`);
                                if (nextButton) nextButton.click();
                                currentIndex++;
                                processNextTrack();
                            }
                        }, 100);
                    } else if (matchingMethod === 'search') {
                        const searchIcon = document.querySelector('#recording-assoc-bubble img.search');
                        if (searchIcon) {
                            searchIcon.click();
                            console.log(`MusicBrainz Quick Tools: Searching for track ${currentIndex + 1}.`);

                            const observer = new MutationObserver((mutations, obs) => {
                                const firstSearchResult = document.querySelector('.ui-autocomplete .ui-menu-item a');
                                const noResultsItem = document.querySelector('.ui-autocomplete .ui-menu-item')?.textContent.includes('(No results)');

                                if (firstSearchResult) {
                                    obs.disconnect();
                                    firstSearchResult.click();
                                    console.log(`MusicBrainz Quick Tools: Selected first search result for track ${currentIndex + 1}.`);

                                    setTimeout(() => {
                                        const confidence = getConfidenceLevel(trackRow);

                                        if (confidence && shouldIgnore(confidence)) {
                                            console.log(`MusicBrainz Quick Tools: Match for track ${currentIndex + 1} has confidence '${confidence}', ignoring and unlinking.`);
                                            const addNewRecordingButton = document.querySelector('#recording-assoc-bubble #add-new-recording');
                                            if (addNewRecordingButton) {
                                                addNewRecordingButton.click();
                                            }
                                        }

                                        if (nextButton) {
                                            nextButton.click();
                                        } else {
                                            console.log(`MusicBrainz Quick Tools: Could not find the "Next" button for track ${currentIndex + 1}.`);
                                        }

                                        currentIndex++;
                                        processNextTrack();
                                    }, 100);
                                } else if (noResultsItem) {
                                    obs.disconnect();
                                    console.log(`MusicBrainz Quick Tools: No search results found for track ${currentIndex + 1}. Skipping.`);
                                    if (nextButton) {
                                        nextButton.click();
                                    }
                                    currentIndex++;
                                    processNextTrack();
                                }
                            });

                            observer.observe(document.body, {
                                childList: true,
                                subtree: true
                            });

                        } else {
                            console.log(`MusicBrainz Quick Tools: Could not find search icon for track ${currentIndex + 1}. Skipping.`);
                            if (nextButton) {
                                nextButton.click();
                            } else {
                                console.log(`MusicBrainz Quick Tools: Could not find the "Next" button for track ${currentIndex + 1}.`);
                            }
                            currentIndex++;
                            processNextTrack();
                        }
                    }
                }, 1000);
            }
            processNextTrack();
        });
    }

    function openIsrcModal() {
        const overlay = document.createElement('div');
        overlay.id = 'quick-tools-isrc-overlay';
        overlay.style.cssText = `
            position: fixed; top: 0; left: 0; width: 100%; height: 100%;
            background: rgba(0, 0, 0, 0.5); z-index: 10000;
            display: flex; align-items: center; justify-content: center;
        `;

        const modal = document.createElement('div');
        modal.style.cssText = `
            background: white; padding: 20px; border-radius: 8px;
            width: 400px; box-shadow: 0 4px 6px rgba(0,0,0,0.1);
            font-family: inherit; display: flex; flex-direction: column; gap: 15px;
        `;

        modal.innerHTML = `
            <h2 style="margin: 0; font-size: 1.2em;">Match Recordings by ISRC</h2>
            <p style="margin: 0; font-size: 0.9em; color: #555;">
                Paste a list of ISRCs below, one per line.<br>
                Line 1 matches the track selected in the 'Start at' dropdown, Line 2 matches the next, etc.
            </p>
            <p style="margin: 0; padding: 8px 10px; font-size: 0.85em; background: #fff8e1; border-left: 3px solid #f9a825; border-radius: 2px; color: #555;">
                ⚠️ Requires the companion script
                <a href="https://github.com/chaban-mb/userscripts/raw/main/src/MusicBrainz%20Search%20by%20ISRC%20in%20release%20editor.user.js"
                   target="_blank" rel="noopener noreferrer" style="color: #1a73e8;">
                    MusicBrainz: Search by ISRC in release editor
                </a>
                to be installed and active.
            </p>
            <textarea id="isrc-paste-area" rows="15" style="width: 100%; padding: 8px; border: 1px solid #ccc; border-radius: 4px; box-sizing: border-box; resize: vertical;" placeholder="US-RC1-76-09839\n..."></textarea>
            <div style="display: flex; justify-content: flex-end; gap: 10px;">
                <button type="button" id="isrc-cancel-btn" style="padding: 6px 12px; cursor: pointer; border: 1px solid #ccc; background: #f8f8f8; border-radius: 4px;">Cancel</button>
                <button type="button" id="isrc-start-btn" style="padding: 6px 12px; cursor: pointer; border: 1px solid transparent; background: #4CAF50; color: white; border-radius: 4px; font-weight: bold;">Start Matching</button>
            </div>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        document.getElementById('isrc-cancel-btn').addEventListener('click', () => {
            overlay.remove();
        });

        document.getElementById('isrc-start-btn').addEventListener('click', () => {
            const isrcText = document.getElementById('isrc-paste-area').value;
            overlay.remove();
            startIsrcMatching(isrcText);
        });
    }

    function startIsrcMatching(isrcText) {
        const isrcs = isrcText.split('\n').map(s => s.trim());
        const isrcButtons = document.querySelectorAll('.musicbrainz-quick-tool-button');
        const isrcButton = Array.from(isrcButtons).find(btn => btn.textContent === 'Match by ISRC');
        if (isrcButton) isrcButton.style.backgroundColor = '#ebbba0';

        runProcess(() => {
            const startAtDropdown = document.getElementById('start-at-dropdown');
            const startIndex = startAtDropdown ? parseInt(startAtDropdown.value) : 0;

            function processNextTrack() {
                if (isCancelled || currentIndex >= editButtons.length) {
                    if (isrcButton) isrcButton.style.backgroundColor = '#bceba0';
                    removeCancelButton();
                    enableMainButtons();
                    highlightAllDifferences();
                    return;
                }

                const listIndex = currentIndex - startIndex;
                const remainingIsrcs = isrcs.slice(listIndex).some(s => s);
                if (!remainingIsrcs) {
                    if (isrcButton) isrcButton.style.backgroundColor = '#bceba0';
                    removeCancelButton();
                    enableMainButtons();
                    highlightAllDifferences();
                    return;
                }

                if (!isrcs[listIndex]) {
                    currentIndex++;
                    processNextTrack();
                    return;
                }

                const currentButton = editButtons[currentIndex];
                const trackRow = currentButton.closest('tr.track');
                currentButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
                currentButton.click();

                setTimeout(() => {
                    const nextButton = document.querySelector('#recording-assoc-bubble button[data-click="nextTrack"]');
                    const searchInput = document.querySelector('#recording-assoc-bubble input.name');
                    const searchIcon = document.querySelector('#recording-assoc-bubble img.search');

                    function advanceOrClose() {
                        if (searchInput) searchInput.blur();
                        document.querySelectorAll('.ui-autocomplete').forEach(el => el.style.display = 'none');
                        const hasMore = isrcs.slice(listIndex + 1).some(s => s);
                        if (hasMore && nextButton) {
                            nextButton.click();
                        } else {
                            closeRecordingBubble();
                        }
                        currentIndex++;
                        processNextTrack();
                    }

                    if (searchInput && searchIcon) {
                        setInputValue(searchInput, isrcs[listIndex]);
                        console.log(`MusicBrainz Quick Tools: Searching ISRC for track ${currentIndex + 1}.`);

                        const observer = new MutationObserver((mutations, obs) => {
                            const autocompleteMenu = document.querySelector('.ui-autocomplete');
                            if (!autocompleteMenu) return;

                            const noResultsItem = Array.from(document.querySelectorAll('.ui-autocomplete .ui-menu-item')).find(item => item.textContent.includes('(No results)'));
                            const searchResults = Array.from(document.querySelectorAll('.ui-autocomplete .ui-menu-item a')).filter(a => {
                                return !a.textContent.includes('Switch back') && !a.textContent.includes('Add a new recording') && !a.textContent.includes('(No results)');
                            });

                            if (searchResults.length > 0) {
                                obs.disconnect();

                                let bestCandidate = null;
                                let bestScore = -1;

                                searchResults.forEach(a => {
                                    const lengthSpan = a.querySelector('.autocomplete-length');
                                    const lengthText = lengthSpan ? lengthSpan.textContent.trim() : null;

                                    let title = '';
                                    for (const node of a.childNodes) {
                                        if (node.nodeType === Node.TEXT_NODE) {
                                            title += node.textContent;
                                        }
                                    }
                                    title = title.trim();

                                    const artistSpan = Array.from(a.querySelectorAll('.autocomplete-comment')).find(span => span.textContent.trim().startsWith('by '));
                                    const artist = artistSpan ? artistSpan.textContent.replace('by ', '').trim() : '';

                                    const candidateData = { name: title, length: lengthText, artist: artist, element: a };
                                    const confidence = getCandidateConfidence(trackRow, candidateData);

                                    if (!shouldIgnore(confidence)) {
                                        const score = confidence === null ? 4 : (confidence === 'yellow' ? 3 : (confidence === 'orange' ? 2 : (confidence === 'dark-orange' ? 1 : 0)));
                                        if (score > bestScore) {
                                            bestScore = score;
                                            bestCandidate = candidateData;
                                        }
                                    }
                                });

                                if (bestCandidate) {
                                    bestCandidate.element.click();
                                    console.log(`MusicBrainz Quick Tools: Selected best match for ISRC on track ${currentIndex + 1}.`);
                                    setTimeout(() => {
                                        advanceOrClose();
                                    }, 100);
                                } else {
                                    console.log(`MusicBrainz Quick Tools: No acceptable match found for track ${currentIndex + 1}. Unlinking.`);
                                    const addNewRecordingButton = document.querySelector('#recording-assoc-bubble #add-new-recording');
                                    if (addNewRecordingButton) addNewRecordingButton.click();
                                    advanceOrClose();
                                }
                            } else if (noResultsItem) {
                                obs.disconnect();
                                console.log(`MusicBrainz Quick Tools: No ISRC results found for track ${currentIndex + 1}. Skipping.`);
                                advanceOrClose();
                            }
                        });

                        observer.observe(document.body, { childList: true, subtree: true });
                    } else {
                        console.log(`MusicBrainz Quick Tools: Could not find search input for track ${currentIndex + 1}. Skipping.`);
                        advanceOrClose();
                    }
                }, 1000);
            }
            processNextTrack();
        });
    }

    function startUnlinking() {
        const unlinkButtons = document.querySelectorAll('.musicbrainz-quick-tool-button');
        const unlinkButton = Array.from(unlinkButtons).find(btn => btn.textContent === 'Unlink all tracks');
        if (unlinkButton) unlinkButton.style.backgroundColor = '#ebbba0';

        runProcess(() => {
            function processNextTrack() {
                if (isCancelled || currentIndex >= editButtons.length) {
                    if (unlinkButton) unlinkButton.style.backgroundColor = '#bceba0';
                    removeCancelButton();
                    enableMainButtons();
                    highlightAllDifferences();
                    return;
                }

                const currentButton = editButtons[currentIndex];
                currentButton.scrollIntoView({ behavior: 'smooth', block: 'center' });
                currentButton.click();

                setTimeout(() => {
                    const addNewRecordingButton = document.querySelector('#recording-assoc-bubble #add-new-recording');
                    const nextButton = document.querySelector('#recording-assoc-bubble button[data-click="nextTrack"]');

                    if (addNewRecordingButton) {
                        addNewRecordingButton.click();
                        console.log(`MusicBrainz Quick Tools: Unlinked track ${currentIndex + 1} and selected to add a new recording.`);
                    } else {
                        console.log(`MusicBrainz Quick Tools: Could not find "Add a new recording" button for track ${currentIndex + 1}. Skipping.`);
                    }

                    if (nextButton) {
                        nextButton.click();
                    } else {
                        console.log(`MusicBrainz Quick Tools: Could not find the "Next" button for track ${currentIndex + 1}.`);
                    }

                    highlightAllDifferences();

                    currentIndex++;
                    processNextTrack();
                }, 1000);
            }
            processNextTrack();
        });
    }

    function initializeQuickTools() {
        try {
            const recordingsTabContent = document.getElementById('recordings');
            if (!recordingsTabContent) return;

            const isVisible = recordingsTabContent.getAttribute('aria-hidden') === 'false' ||
                              recordingsTabContent.offsetParent !== null;

            if (isVisible) {
                if (addQuickToolsButtons()) {
                    highlightAllDifferences();
                } else {
                    const startAtSelect = document.getElementById('start-at-dropdown');
                    if (startAtSelect) populateStartAtOptions(startAtSelect);
                }
            }
        } catch (err) {
            console.error("MusicBrainz Quick Tools: Error in initializeQuickTools:", err);
        }
    }

    document.body.addEventListener('click', (event) => {
        const target = event.target;
        if (target.classList.contains('edit-track-recording')) {
            currentTrackRow = target.closest('tr.track');
        }
    });

    const recordingPopup = document.getElementById('recording-assoc-bubble');
    if (recordingPopup) {
        const popupObserver = new MutationObserver((mutations) => {
            mutations.forEach(mutation => {
                if (mutation.addedNodes.length || mutation.removedNodes.length) {
                    if (currentTrackRow) {
                        setTimeout(() => {
                            highlightSingleTrack(currentTrackRow);
                        }, 100);
                    }
                }
            });
        });

        console.log("MusicBrainz Quick Tools Debug: Initializing MutationObserver on the recording association bubble.");
        popupObserver.observe(recordingPopup, { childList: true, subtree: true });
    }

    function createStartAtDropdown() {
        const container = document.createElement('span');
        container.style.display = 'inline-flex';
        container.style.alignItems = 'center';

        const separator = document.createElement('span');
        separator.textContent = '|';
        separator.style.margin = '0 10px 0 5px';
        separator.style.color = '#ccc';
        container.appendChild(separator);

        const label = document.createElement('span');
        label.textContent = 'Start at:';
        label.style.fontWeight = 'bold';
        label.style.marginRight = '5px';
        container.appendChild(label);

        const select = document.createElement('select');
        select.id = 'start-at-dropdown';
        select.style.cssText = `
            padding: 4px;
            border: 1px solid #ddd;
            border-radius: 4px;
            font-size: 1em;
        `;

        populateStartAtOptions(select);

        container.appendChild(select);
        return container;
    }

    const globalObserver = new MutationObserver(() => {
        initializeQuickTools();
    });

    globalObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-hidden', 'style', 'class']
    });

    initializeQuickTools();

})();
