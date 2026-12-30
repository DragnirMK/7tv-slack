// ==UserScript==
// @name         7TV Emote Integration on Slack
// @namespace    http://tampermonkey.net/
// @version      2026-12-30
// @description  Find and replace text with proper 7TV Emote
// @author       Pierre V.
// @match        https://app.slack.com/*
// @icon         https://img.icons8.com/color/1200/slack-new.jpg
// @grant        none
// @updateURL    https://raw.githubusercontent.com/DragnirMK/7tv-slack/main/script.user.js
// @downloadURL  https://raw.githubusercontent.com/DragnirMK/7tv-slack/main/script.user.js
// ==/UserScript==

(function () {
    'use strict';

    const CONFIG = {
        API_URL: "https://7tv.io/v3/gql",
        NATIVE_EMOJIS_URL: "https://cdn.jsdelivr.net/npm/emojibase-data@16.0.3/en/shortcodes/iamcal.json",
        EMOTE_REGEX: /^:(\S+):$/,
        QUERY_REGEX: /(?:^|\s):(\S{2,})$/,
        AUTO_ACTIVE_QUERY_REGEX: /^(?:\w+|:\S*[^\s:])$/,
        PLAIN_NAME_REGEX: /^\w+$/,
        SEARCHABLE_NAME_REGEX: /[\p{L}\p{N}]/u,
        EMOTE_CDN_URL: "https://cdn.7tv.app/emote",
        PUNCTUATION_EMOTES: new Map([
            [":)", "01K7799YAGDY7Q0FPS2T7FN74A"],
            [":))", "01GXPR2YTR0009ADYPBJ4AM1WG"],
            [":)))", "01GRS8WN4G0001TG5544QSNTRH"],
            ["::)", "01J40QF7BG0008XRFEW2M3JFFJ"],
            [":<", "01KEJTPP4HB8MKHQNW1122VEWM"],
            [":*", "01K7CNQ5HYSR40M0KRPRQCP89D"]
        ]),
        CACHE_KEY: "sl_seventv_emote_cache",
        SEARCH_DEBOUNCE_MS: 300,
        SEARCH_LIMIT: 100,
        LIST_SIZE: 10,
        POPUP_GAP: 8,
        SELECTORS: {
            MESSAGES_LIST: 'div.c-virtual_list__scroll_container[role="presentation"]',
            THREAD_LIST: 'div.c-virtual_list__scroll_container[role="list"]',
            MESSAGE_ITEMS: 'div.c-virtual_list__item',
            RICH_TEXT: 'div[class="p-rich_text_section"]',
            EDITORS: 'div[data-qa="message_input"] div.ql-editor',
            CUSTOM_POPUP: '#my-custom-emote-popup',
            NATIVE_MENU: '[data-qa="texty_autocomplete_menu"]',
            NATIVE_EMOJIS: 'img[data-stringify-emoji]'
        }
    };

    let messagesObserver = null;
    let threadObserver = null;
    let searchTimeout = null;
    let searchId = 0;
    let currentUrl = location.href;
    let currentInput = null;
    let currentQuery = null;
    let selectedIndex = 0;
    let isEmoteListFocused = false;
    const emoteCache = JSON.parse(localStorage.getItem(CONFIG.CACHE_KEY) || "{}");
    const previewCache = new Map();
    const searchCache = new Map();
    const nativeEmojiNames = new Set();

    function injectCustomCSS() {
        const style = document.createElement('style');
        style.innerHTML = `
            ${CONFIG.SELECTORS.CUSTOM_POPUP} li:hover { background: rgba(127, 127, 127, 0.25); }
            body.seventv-list-active .ReactModalPortal ${CONFIG.SELECTORS.NATIVE_MENU} { filter: brightness(0.6); }
        `;
        document.head.appendChild(style);
    }

    function isPlainName(name) {
        return CONFIG.PLAIN_NAME_REGEX.test(name);
    }

    function isMatchingName(foundName, name) {
        return isPlainName(name) || foundName.toLowerCase() === name.toLowerCase();
    }

    function createEmoteFilter(exactMatch) {
        return {
            category: "TOP", exact_match: exactMatch, case_sensitive: false,
            ignore_tags: false, zero_width: false, animated: false, aspect_ratio: ""
        };
    }

    async function queryFrom7TV(query, variables) {
        const response = await fetch(CONFIG.API_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                query,
                variables: { ...variables, sort: { value: "popularity", order: "DESCENDING" } }
            })
        });
        const { data, errors } = await response.json();
        if (!data) throw new Error(errors?.[0]?.message ?? `HTTP ${response.status}`);
        return data;
    }

    async function fetchEmoteNames(query) {
        const variables = { query, limit: CONFIG.SEARCH_LIMIT, filter: createEmoteFilter(false) };
        const { matches, homonyms } = await queryFrom7TV(`
            query SearchEmotes($query: String!, $limit: Int, $sort: Sort, $filter: EmoteSearchFilter, $exact: EmoteSearchFilter) {
              matches: emotes(query: $query, page: 1, sort: $sort, limit: $limit, filter: $filter) { items { name } }
              homonyms: emotes(query: $query, page: 1, sort: $sort, limit: 1, filter: $exact) { count }
            }`, { ...variables, exact: createEmoteFilter(true) });
        const names = (matches?.items ?? []).map(({ name }) => name);

        const pageAfterHomonyms = Math.floor((homonyms?.count ?? 0) / CONFIG.SEARCH_LIMIT) + 1;
        const isComplete = !isPlainName(query) || selectListableNames(names, query).length === CONFIG.LIST_SIZE;
        if (pageAfterHomonyms === 1 || isComplete) return names;

        const { current, next } = await queryFrom7TV(`
            query SearchMoreEmotes($query: String!, $page: Int, $nextPage: Int, $limit: Int, $sort: Sort, $filter: EmoteSearchFilter) {
              current: emotes(query: $query, page: $page, sort: $sort, limit: $limit, filter: $filter) { items { name } }
              next: emotes(query: $query, page: $nextPage, sort: $sort, limit: $limit, filter: $filter) { items { name } }
            }`, { ...variables, page: pageAfterHomonyms, nextPage: pageAfterHomonyms + 1 });
        return [...names, ...[current, next].flatMap(page => page?.items ?? []).map(({ name }) => name)];
    }

    async function fetchExactEmotes(names) {
        const params = names.map((_, i) => `$q${i}: String!`).join(", ");
        const fields = names.map((_, i) => `
            e${i}: emotes(query: $q${i}, page: 1, sort: $sort, limit: ${isPlainName(names[i]) ? 1 : CONFIG.SEARCH_LIMIT}, filter: $filter) {
              items { name host { url files { name } } }
            }`).join("");
        const variables = {
            ...Object.fromEntries(names.map((name, i) => [`q${i}`, name])),
            filter: createEmoteFilter(true)
        };
        const data = await queryFrom7TV(
            `query ResolveEmotes(${params}, $sort: Sort, $filter: EmoteSearchFilter) {${fields}}`, variables
        );
        return names.map((name, i) => parseEmoteData(data[`e${i}`]?.items?.find(item => isMatchingName(item.name, name))));
    }

    function parseEmoteData(emoteItem) {
        if (!emoteItem) return null;
        const filename = emoteItem.host.files.find(f => f.name === "2x.webp")?.name || emoteItem.host.files[0].name;
        return {
            name: emoteItem.name,
            imageUrl: `${emoteItem.host.url}/${filename}`
        };
    }

    function getKnownEmote(name) {
        const punctuationEmoteId = CONFIG.PUNCTUATION_EMOTES.get(name);
        if (punctuationEmoteId) return { name, imageUrl: `${CONFIG.EMOTE_CDN_URL}/${punctuationEmoteId}/2x.webp` };

        const key = name.toLowerCase();
        return [emoteCache[key], previewCache.get(key)].find(emote => emote?.imageUrl && isMatchingName(emote.name, name));
    }

    async function getSingleEmote(emoteName) {
        const key = emoteName.toLowerCase();
        try {
            const knownEmote = getKnownEmote(emoteName);
            if (!knownEmote && !CONFIG.SEARCHABLE_NAME_REGEX.test(emoteName)) return null;

            const emoteData = knownEmote ?? (await fetchExactEmotes([emoteName]))[0];
            if (emoteData && emoteCache[key]?.imageUrl !== emoteData.imageUrl) {
                emoteCache[key] = emoteData;
                localStorage.setItem(CONFIG.CACHE_KEY, JSON.stringify(emoteCache));
            }
            return emoteData;
        } catch (err) {
            console.error(`[7TV] Failed to fetch emote "${emoteName}":`, err);
            return undefined;
        }
    }

    async function resolveListedEmotes(names) {
        const missingNames = names.filter(name => !getKnownEmote(name));
        if (missingNames.length > 0) {
            const emotes = await fetchExactEmotes(missingNames);
            emotes.forEach((emote, i) => {
                if (emote) previewCache.set(missingNames[i].toLowerCase(), emote);
            });
        }
        return names
            .filter(getKnownEmote)
            .map(name => ({ name, imageUrl: getKnownEmote(name).imageUrl }));
    }

    async function loadNativeEmojiNames() {
        try {
            const response = await fetch(CONFIG.NATIVE_EMOJIS_URL);
            Object.values(await response.json()).flat().forEach(name => nativeEmojiNames.add(name));
        } catch (err) {
            console.error("[7TV] Failed to load native emoji names:", err);
        }
    }

    function collectNativeEmojiNames() {
        const labels = [
            ...Array.from(document.querySelectorAll(CONFIG.SELECTORS.NATIVE_EMOJIS), img => img.dataset.stringifyEmoji),
            ...Array.from(getNativeMenu()?.querySelectorAll("li") ?? [], li => li.textContent)
        ];
        labels.forEach(label => {
            const name = label.match(/:([^:]+):/)?.[1];
            if (name) nativeEmojiNames.add(name.toLowerCase());
        });
    }

    function isTakenBySlack(name) {
        return name.toLowerCase().split(":").some(part => nativeEmojiNames.has(part));
    }

    function selectListableNames(names, query) {
        const queryKey = query.toLowerCase();
        const uniqueNames = new Map();
        names.forEach(name => {
            const key = name.toLowerCase();
            if (!uniqueNames.has(key)) uniqueNames.set(key, name);
        });
        return Array.from(uniqueNames)
            .filter(([key, name]) => isPlainName(query) ? isPlainName(name) : key.includes(queryKey))
            .filter(([, name]) => !isTakenBySlack(name))
            .sort(([keyA], [keyB]) => keyB.includes(queryKey) - keyA.includes(queryKey))
            .map(([, name]) => name)
            .slice(0, CONFIG.LIST_SIZE);
    }

    async function searchEmotesList(query) {
        const key = query.toLowerCase();
        try {
            collectNativeEmojiNames();
            if (!CONFIG.SEARCHABLE_NAME_REGEX.test(query)) searchCache.set(key, Array.from(CONFIG.PUNCTUATION_EMOTES.keys()));
            if (!searchCache.has(key)) searchCache.set(key, await fetchEmoteNames(query));
            return await resolveListedEmotes(selectListableNames(searchCache.get(key), query));
        } catch (err) {
            console.error(`[7TV] Failed to fetch emotes for "${query}":`, err);
            return [];
        }
    }

    function isInsideCodeBlock(node) {
        const el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
        return el ? el.closest('code') !== null : false;
    }

    function createEmoteImage(emote) {
        if (!emote) return null;
        const img = document.createElement("img");
        img.src = emote.imageUrl;
        img.title = `:${emote.name}:`;
        return img;
    }

    async function processMessageNode(div) {
        if (!div || isInsideCodeBlock(div)) return;

        if (div.nodeType === Node.ELEMENT_NODE && div.role === 'img') {
            const match = div.textContent.trim().match(CONFIG.EMOTE_REGEX);
            if (!match) return;
            const emote = createEmoteImage(await getSingleEmote(match[1]));
            if (emote) div.replaceWith(emote);

        } else if (div.nodeType === Node.TEXT_NODE) {
            const words = div.textContent.split(' ');
            const processedParts = await Promise.all(words.map(async (text) => {
                const match = text.match(CONFIG.EMOTE_REGEX);
                const emote = match ? await getSingleEmote(match[1]) : null;
                return { emote, content: createEmoteImage(emote) ?? text };
            }));

            if (processedParts.some(({ emote }) => emote)) {
                const newNodes = processedParts.reduce((arr, { content }) => {
                    const lastIdx = arr.length - 1;
                    if (typeof content === 'string' && typeof arr[lastIdx] === 'string') {
                        arr[lastIdx] += ' ' + content;
                    } else {
                        arr.push(content);
                    }
                    return arr;
                }, []);
                div.replaceWith(...newNodes);
            }
        } else {
            Array.from(div.childNodes).forEach(processMessageNode);
        }
    }

    function replaceWithEmotes(messageDiv) {
        const textSection = messageDiv.querySelector(CONFIG.SELECTORS.RICH_TEXT);
        if (textSection) processMessageNode(textSection);
    }

    function setupChatObserver(containerList) {
        containerList.querySelectorAll(CONFIG.SELECTORS.MESSAGE_ITEMS).forEach(replaceWithEmotes);

        const observer = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                for (const node of mutation.addedNodes) {
                    if (node.nodeType === Node.ELEMENT_NODE && node.classList.contains("c-virtual_list__item")) {
                        replaceWithEmotes(node);
                    }
                }
            }
        });

        observer.observe(containerList, { childList: true });
        return observer;
    }

    function bindListObserver(selector, existingObserver) {
        const list = document.querySelector(selector);
        if (!list) return { list: null, observer: existingObserver };

        if (existingObserver) existingObserver.disconnect();
        const newObserver = setupChatObserver(list);

        return { list, observer: newObserver };
    }

    function getCustomPopup() {
        return document.querySelector(CONFIG.SELECTORS.CUSTOM_POPUP);
    }

    function getNativeMenu() {
        return Array.from(document.querySelectorAll(CONFIG.SELECTORS.NATIVE_MENU))
            .find(menu => !menu.closest(CONFIG.SELECTORS.CUSTOM_POPUP));
    }

    function createCustomPopup() {
        const customPopup = document.createElement("div");
        customPopup.id = "my-custom-emote-popup";
        customPopup.className = "ReactModal__Content ReactModal__Content--after-open popover c-popover__content";
        customPopup.style.position = "fixed";
        customPopup.style.zIndex = "999999";
        customPopup.style.outline = "none";

        customPopup.innerHTML = `
            <div role="presentation">
                <div class="c-texty_autocomplete c-texty_autocomplete--emoji">
                    <div class="c-texty_autocomplete__body" id="my-custom-emote-popup-body"></div>
                    <div class="c-texty_autocomplete__help">
                        <span class="c-texty_autocomplete__help_item"><strong>7TV</strong></span>
                        <span class="c-texty_autocomplete__help_item"><strong>← →</strong> changer de liste</span>
                        <span class="c-texty_autocomplete__help_item"><strong>↑ ↓</strong> naviguer</span>
                        <span class="c-texty_autocomplete__help_item"><strong>échap</strong> annuler</span>
                    </div>
                </div>
            </div>
        `;
        customPopup.addEventListener("mousedown", (e) => e.preventDefault());
        document.body.appendChild(customPopup);
        return customPopup;
    }

    function positionCustomPopup(customPopup) {
        const { width } = customPopup.getBoundingClientRect();
        const nativeRect = getNativeMenu()?.getBoundingClientRect();
        const inputRect = currentInput.getBoundingClientRect();
        let left = inputRect.left;
        let bottom = inputRect.top;

        if (nativeRect) {
            const rightSlot = nativeRect.right + CONFIG.POPUP_GAP;
            const leftSlot = nativeRect.left - CONFIG.POPUP_GAP - width;

            if (rightSlot + width <= window.innerWidth) {
                left = rightSlot;
                bottom = nativeRect.bottom;
            } else if (leftSlot >= 0) {
                left = leftSlot;
                bottom = nativeRect.bottom;
            } else {
                left = nativeRect.left;
                bottom = nativeRect.top - CONFIG.POPUP_GAP;
            }
        }

        customPopup.style.left = `${Math.max(0, Math.min(left, window.innerWidth - width))}px`;
        customPopup.style.bottom = `${window.innerHeight - bottom}px`;
    }

    function removeCustomPopup() {
        clearTimeout(searchTimeout);
        searchId++;
        isEmoteListFocused = false;
        getCustomPopup()?.remove();
        document.body.classList.remove("seventv-list-active");
    }

    function isEmoteListActive() {
        return isEmoteListFocused || (!getNativeMenu() && CONFIG.AUTO_ACTIVE_QUERY_REGEX.test(currentQuery));
    }

    function refreshCustomPopup() {
        const customPopup = getCustomPopup();
        if (!customPopup) return;

        if (!currentInput.isConnected) {
            removeCustomPopup();
            return;
        }

        const isActive = isEmoteListActive();
        document.body.classList.toggle("seventv-list-active", isActive);
        customPopup.querySelectorAll("li").forEach((item, i) => {
            const isSelected = isActive && i === selectedIndex;
            item.classList.toggle("c-texty_autocomplete__result--selected", isSelected);
            item.setAttribute("aria-selected", String(isSelected));
        });
        positionCustomPopup(customPopup);
    }

    function selectEmoteItem(items, index) {
        selectedIndex = (index + items.length) % items.length;
        refreshCustomPopup();
        items[selectedIndex].scrollIntoView({ block: "nearest" });
    }

    function focusEmoteList(isFocused) {
        isEmoteListFocused = isFocused;
        refreshCustomPopup();
    }

    function createEmoteListItem(emote) {
        const li = document.createElement("li");
        li.tabIndex = "-1";
        li.className = "tab_complete_ui_item c-texty_autocomplete__result c-texty_autocomplete__result--small";
        li.setAttribute("role", "option");
        li.__emote = emote;

        const img = document.createElement("img");
        img.src = emote.imageUrl;
        img.alt = `:${emote.name}:`;
        img.className = "c-emoji c-emoji__medium c-texty_autocomplete__result_emoji";

        const label = document.createElement("span");
        label.className = "c-texty_autocomplete__result_name overflow_ellipsis";
        label.textContent = `:${emote.name}:`;

        li.append(img, label);
        li.addEventListener("mousedown", () => insertEmoteText(currentInput, emote));
        return li;
    }

    function updateEmotePopup(query) {
        clearTimeout(searchTimeout);
        const id = ++searchId;

        searchTimeout = setTimeout(async () => {
            const emotes = await searchEmotesList(query);
            if (id !== searchId) return;

            if (emotes.length === 0) {
                removeCustomPopup();
                return;
            }

            const customPopup = getCustomPopup() ?? createCustomPopup();
            const newEmoteList = document.createElement("ul");
            newEmoteList.className = "c-texty_autocomplete__results";
            newEmoteList.setAttribute("role", "listbox");
            newEmoteList.append(...emotes.map(createEmoteListItem));
            customPopup.querySelector("#my-custom-emote-popup-body").replaceChildren(newEmoteList);

            selectedIndex = 0;
            refreshCustomPopup();
        }, CONFIG.SEARCH_DEBOUNCE_MS);
    }

    function insertEmoteText(textInput, emote) {
        const selection = window.getSelection();
        if (!selection.rangeCount) return;

        const range = selection.getRangeAt(0);
        const node = range.startContainer;

        if (!textInput.contains(node)) return;

        const textBeforeCursor = node.textContent.substring(0, range.startOffset);
        const textAfterCursor = node.textContent.substring(range.startOffset);
        const typedQuery = textBeforeCursor.match(CONFIG.QUERY_REGEX)?.[1];

        if (typedQuery) {
            const queryStart = textBeforeCursor.length - typedQuery.length - 1;
            const newEmoteText = `:${emote.name}: `;
            node.textContent = textBeforeCursor.substring(0, queryStart) + newEmoteText + textAfterCursor;

            const newCursorPos = queryStart + newEmoteText.length;
            const newRange = document.createRange();
            newRange.setStart(node, newCursorPos);
            newRange.setEnd(node, newCursorPos);

            selection.removeAllRanges();
            selection.addRange(newRange);

            textInput.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
        }
        removeCustomPopup();
    }

    function getTypedQuery() {
        const selection = window.getSelection();
        if (!selection.rangeCount || !selection.isCollapsed) return { textInput: null, query: null };

        const { startContainer, startOffset } = selection.getRangeAt(0);
        const textInput = startContainer.nodeType === Node.TEXT_NODE
            ? startContainer.parentElement?.closest(CONFIG.SELECTORS.EDITORS)
            : null;
        if (!textInput) return { textInput: null, query: null };

        const textBeforeCursor = startContainer.textContent.substring(0, startOffset);
        return { textInput, query: textBeforeCursor.match(CONFIG.QUERY_REGEX)?.[1] ?? null };
    }

    function syncEmotePopup() {
        const { textInput, query } = getTypedQuery();
        if (query === currentQuery && (!query || textInput === currentInput)) return;

        currentQuery = query;
        isEmoteListFocused = false;

        if (!query) {
            removeCustomPopup();
            return;
        }
        if (query.endsWith(":")) removeCustomPopup();
        currentInput = textInput;
        updateEmotePopup(query);
    }

    function handlePopupKeyboardNav(e) {
        const customPopup = getCustomPopup();
        if (!customPopup || !currentInput.contains(e.target)) return;
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.isComposing) return;

        const items = Array.from(customPopup.querySelectorAll("li"));
        const isActive = isEmoteListActive();
        const hasNativeMenu = Boolean(getNativeMenu());

        const preventDefaultActions = () => {
            e.preventDefault();
            e.stopImmediatePropagation();
        };

        if (e.key === "Escape") {
            if (!hasNativeMenu) preventDefaultActions();
            removeCustomPopup();
            return;
        }

        if (!isActive) {
            if (e.key === "ArrowRight") {
                preventDefaultActions();
                focusEmoteList(true);
            }
            return;
        }

        switch (e.key) {
            case "ArrowLeft":
                if (!hasNativeMenu) return;
                preventDefaultActions();
                focusEmoteList(false);
                break;
            case "ArrowDown":
                preventDefaultActions();
                selectEmoteItem(items, selectedIndex + 1);
                break;
            case "ArrowUp":
                preventDefaultActions();
                selectEmoteItem(items, selectedIndex - 1);
                break;
            case "Enter":
            case "Tab":
                preventDefaultActions();
                insertEmoteText(currentInput, items[selectedIndex].__emote);
                break;
        }
    }

    function bindSuggestionListeners() {
        document.addEventListener("selectionchange", syncEmotePopup);
        document.addEventListener("keydown", handlePopupKeyboardNav, true);
        document.addEventListener("mousedown", (e) => {
            const customPopup = getCustomPopup();
            if (customPopup && !customPopup.contains(e.target)) removeCustomPopup();
        }, true);
    }

    function runScript() {
        let messagesListDOM = null;
        let threadListDOM = null;
        let isChecking = false;

        const mainObserver = new MutationObserver(() => {
            if (isChecking) return;
            isChecking = true;

            requestAnimationFrame(() => {
                isChecking = false;

                if (location.href !== currentUrl) {
                    currentUrl = location.href;
                    messagesListDOM = null;
                    threadListDOM = null;
                }

                if (!messagesListDOM || !messagesListDOM.isConnected) {
                    const result = bindListObserver(CONFIG.SELECTORS.MESSAGES_LIST, messagesObserver);
                    messagesListDOM = result.list;
                    messagesObserver = result.observer;
                }

                if (!threadListDOM || !threadListDOM.isConnected) {
                    const result = bindListObserver(CONFIG.SELECTORS.THREAD_LIST, threadObserver);
                    threadListDOM = result.list;
                    threadObserver = result.observer;
                }

                refreshCustomPopup();
            });
        });

        mainObserver.observe(document.body, { childList: true, subtree: true });
    }

    injectCustomCSS();
    loadNativeEmojiNames();
    bindSuggestionListeners();
    runScript();

})();
