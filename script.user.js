// ==UserScript==
// @name         7TV Emote Integration on Slack
// @namespace    http://tampermonkey.net/
// @version      2026-02-23
// @description  Find and replace text with proper 7TV Emote
// @author       Pierre V.
// @match        https://app.slack.com/*
// @icon         https://img.icons8.com/color/1200/slack-new.jpg
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const CONFIG = {
        API_URL: "https://7tv.io/v3/gql",
        EMOTE_REGEX: /^:([A-Z0-9_:]+):$/i,
        CACHE_KEY: "sl_seventv_emote_cache",
        SEARCH_DEBOUNCE_MS: 300,
        SELECTORS: {
            MESSAGES_LIST: 'div.c-virtual_list__scroll_container[role="presentation"]',
            THREAD_LIST: 'div.c-virtual_list__scroll_container[role="list"]',
            MESSAGE_ITEMS: 'div.c-virtual_list__item',
            RICH_TEXT: 'div[class="p-rich_text_section"]',
            EDITORS: 'div[data-qa="message_input"] div.ql-editor'
        }
    };

    let messagesObserver = null;
    let threadObserver = null;
    let searchTimeout = null;
    let currentUrl = location.href;
    const emoteCache = JSON.parse(localStorage.getItem(CONFIG.CACHE_KEY) || "{}");

    function injectCustomCSS() {
        const style = document.createElement('style');
        style.innerHTML = `
            body.seventv-popup-open div[data-qa="texty_autocomplete_menu"]:not(#my-custom-emote-popup *) { display: none !important; }
            body.seventv-popup-open .ReactModalPortal:has([data-qa="texty_autocomplete_menu"]) { display: none !important; }
        `;
        document.head.appendChild(style);
    }

    async function fetchFrom7TV(query, limit = 1, exactMatch = true) {
        const body = JSON.stringify({
            operationName: "SearchEmotes",
            variables: {
                query, limit, page: 1,
                sort: { value: "popularity", order: "DESCENDING" },
                filter: {
                    category: "TOP", exact_match: exactMatch, case_sensitive: false,
                    ignore_tags: false, zero_width: false, animated: false, aspect_ratio: ""
                }
            },
            query: `
                query SearchEmotes($query: String!, $page: Int, $sort: Sort, $limit: Int, $filter: EmoteSearchFilter) {
                  emotes(query: $query, page: $page, sort: $sort, limit: $limit, filter: $filter) {
                    items { id name owner { username } host { url files { name format width height } } }
                  }
                }`
        });

        const response = await fetch(CONFIG.API_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body
        });
        return response.json();
    }

    function parseEmoteData(emoteItem) {
        if (!emoteItem) return null;
        const filename = emoteItem.host.files.find(f => f.name === "2x.webp")?.name || emoteItem.host.files[0].name;
        return {
            name: emoteItem.name,
            imageUrl: `${emoteItem.host.url}/${filename}`
        };
    }

    async function getSingleEmote(emoteName) {
        const key = emoteName.toLowerCase();
        if (emoteCache[key]) return emoteCache[key];

        try {
            const result = await fetchFrom7TV(emoteName, 1, true);
            const emoteData = parseEmoteData(result?.data?.emotes?.items?.[0]);

            if (emoteData) {
                emoteCache[key] = emoteData;
                localStorage.setItem(CONFIG.CACHE_KEY, JSON.stringify(emoteCache));
            }
            return emoteData;
        } catch (err) {
            console.error(`[7TV] Failed to fetch emote "${emoteName}":`, err);
            return undefined;
        }
    }

    async function searchEmotesList(query) {
        if (!query || query.length < 2) return [];
        try {
            const result = await fetchFrom7TV(query, 10, false);
            return result?.data?.emotes?.items || [];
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

    function getOrCreateCustomPopup(textInput) {
        let customPopup = document.querySelector("#my-custom-emote-popup");

        if (!customPopup) {
            customPopup = document.createElement("div");
            customPopup.id = "my-custom-emote-popup";
            customPopup.className = "ReactModal__Content ReactModal__Content--after-open popover c-popover__content";
            customPopup.style.position = "fixed";
            customPopup.style.zIndex = "999999";
            customPopup.style.outline = "none";

            customPopup.innerHTML = `
                <div role="presentation">
                    <div data-qa="texty_autocomplete_menu" class="c-texty_autocomplete c-texty_autocomplete--emoji">
                        <div class="c-texty_autocomplete__body" id="my-custom-emote-popup-body"></div>
                        <div class="c-texty_autocomplete__help">
                            <span class="c-texty_autocomplete__help_item c-texty_autocomplete__help_item--narrow">
                                <i class="c-icon c-icon--arrow-up-medium c-icon--inline" aria-hidden="true"></i>
                                <i class="c-icon c-icon--arrow-down-medium c-icon--inline" aria-hidden="true"></i> naviguer
                            </span>
                            <span class="c-texty_autocomplete__help_item">
                                <i class="c-icon c-icon--enter c-icon--inherit c-icon--inline" aria-hidden="true"></i> sélectionner
                            </span>
                            <span class="c-texty_autocomplete__help_item"><strong>échap</strong> annuler</span>
                        </div>
                    </div>
                </div>
            `;
            document.body.appendChild(customPopup);
        }

        document.body.classList.add("seventv-popup-open");

        const inputRect = textInput.getBoundingClientRect();
        customPopup.style.left = `${inputRect.left}px`;
        customPopup.style.top = `${inputRect.top - 30}px`;
        customPopup.style.transform = "translateY(-100%)";

        return document.querySelector("#my-custom-emote-popup-body");
    }

    function removeCustomPopup() {
        const customPopup = document.querySelector("#my-custom-emote-popup");
        if (customPopup) customPopup.remove();
        document.body.classList.remove("seventv-popup-open");
    }

    function createEmoteListItem(textInput, emote) {
        const li = document.createElement("li");
        li.tabIndex = "-1";
        li.className = "tab_complete_ui_item c-texty_autocomplete__result c-texty_autocomplete__result--small";
        li.id = `popup-item-:${emote.name}:`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", "false");
        li.__emote = emote;

        const parsedEmote = parseEmoteData(emote);

        li.innerHTML = `
            <img src="${parsedEmote.imageUrl}" class="c-emoji c-emoji__medium c-texty_autocomplete__result_emoji"
                 alt=":${emote.name}:" aria-label="Emoji ${emote.name}" data-qa="emoji"
                 data-stringify-type="emoji" data-stringify-emoji=":${emote.name}:">
            <span class="c-texty_autocomplete__result_name overflow_ellipsis">:${emote.name}:</span>
        `;

        li.addEventListener("mousedown", (e) => {
            e.preventDefault();
            insertEmoteText(textInput, emote);
        });

        li.addEventListener("mouseenter", () => {
            const items = Array.from(li.parentElement.querySelectorAll("li.tab_complete_ui_item"));
            updateListSelection(items, items.indexOf(li));
        });

        return li;
    }

    function updateListSelection(items, index) {
        items.forEach((item, i) => {
            const isSelected = i === index;
            item.classList.toggle("c-texty_autocomplete__result--selected", isSelected);
            item.setAttribute("aria-selected", String(isSelected));
            if (isSelected) item.scrollIntoView({ block: "nearest" });
        });
    }

    function updateEmotePopup(textInput, query) {
        clearTimeout(searchTimeout);

        searchTimeout = setTimeout(async () => {
            const results = await searchEmotesList(query);

            if (results.length === 0) {
                removeCustomPopup();
                return;
            }

            const uniqueEmotes = Array.from(
                new Map(results.map(e => [e.name.toLowerCase(), e])).values()
            );

            const popupBody = getOrCreateCustomPopup(textInput);
            const newEmoteList = document.createElement("ul");
            newEmoteList.className = "c-texty_autocomplete__results";
            newEmoteList.setAttribute("role", "listbox");

            uniqueEmotes.forEach((emote, index) => {
                const li = createEmoteListItem(textInput, emote);
                if (index === 0) {
                    li.classList.add("c-texty_autocomplete__result--selected");
                    li.setAttribute("aria-selected", "true");
                }
                newEmoteList.appendChild(li);
            });

            popupBody.innerHTML = "";
            popupBody.appendChild(newEmoteList);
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
        const lastColonIndex = textBeforeCursor.lastIndexOf(":");

        if (lastColonIndex !== -1) {
            const newEmoteText = `:${emote.name}: `;
            node.textContent = textBeforeCursor.substring(0, lastColonIndex) + newEmoteText + textAfterCursor;

            const newCursorPos = lastColonIndex + newEmoteText.length;
            const newRange = document.createRange();
            newRange.setStart(node, newCursorPos);
            newRange.setEnd(node, newCursorPos);

            selection.removeAllRanges();
            selection.addRange(newRange);

            textInput.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
        }
        removeCustomPopup();
    }

    function handleEditorInput(e, textInput) {
        const selection = window.getSelection();
        if (!selection.rangeCount) {
            removeCustomPopup();
            return;
        }

        const range = selection.getRangeAt(0);
        const node = range.startContainer;

        if (!textInput.contains(node)) {
            removeCustomPopup();
            return;
        }

        const textBeforeCursor = node.textContent.substring(0, range.startOffset);
        const lastColonIndex = textBeforeCursor.lastIndexOf(":");

        if (lastColonIndex !== -1) {
            const query = textBeforeCursor.substring(lastColonIndex + 1);
            if (query.length >= 2 && !query.includes(" ")) {
                updateEmotePopup(textInput, query);
                return;
            }
        }
        removeCustomPopup();
    }

    function handlePopupKeyboardNav(e, textInput) {
        const popup = document.querySelector("#my-custom-emote-popup");
        if (!popup) return;

        const items = Array.from(popup.querySelectorAll("li.tab_complete_ui_item"));
        if (items.length === 0) return;

        const currentIndex = items.findIndex(item => item.classList.contains("c-texty_autocomplete__result--selected"));

        const preventDefaultActions = () => {
            e.preventDefault();
            e.stopImmediatePropagation();
        };

        switch (e.key) {
            case "ArrowDown":
                preventDefaultActions();
                updateListSelection(items, currentIndex < items.length - 1 ? currentIndex + 1 : 0);
                break;
            case "ArrowUp":
                preventDefaultActions();
                updateListSelection(items, currentIndex > 0 ? currentIndex - 1 : items.length - 1);
                break;
            case "Enter":
            case "Tab":
                preventDefaultActions();
                if (currentIndex !== -1 && items[currentIndex].__emote) {
                    insertEmoteText(textInput, items[currentIndex].__emote);
                }
                break;
            case "Escape":
                preventDefaultActions();
                removeCustomPopup();
                break;
        }
    }

    function bindEditorListeners() {
        document.querySelectorAll(CONFIG.SELECTORS.EDITORS).forEach(editor => {
            if (editor._seventv_bound) return;
            editor._seventv_bound = true;

            editor.addEventListener("input", (e) => handleEditorInput(e, editor));
            editor.addEventListener("keydown", (e) => handlePopupKeyboardNav(e, editor), true);
        });
    }

    document.addEventListener("mousedown", (e) => {
        const popup = document.querySelector("#my-custom-emote-popup");
        if (popup && !popup.contains(e.target)) {
            removeCustomPopup();
        }
    });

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

                bindEditorListeners();
            });
        });

        mainObserver.observe(document.body, { childList: true, subtree: true });
    }

    injectCustomCSS();
    runScript();

})();
