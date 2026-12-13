(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const form = byId("search");
  const query = byId("query");
  const mailbox = byId("mailbox");
  const allYears = byId("all-years");
  const yearBars = byId("year-bars");
  const yearEmpty = byId("year-empty");
  const workspace = byId("workspace");
  const results = byId("results");
  const resultCount = byId("result-count");
  const resultNote = byId("result-note");
  const moreButton = byId("more");
  const conversation = byId("conversation");
  const backButton = byId("back");
  const conversationTitle = byId("conversation-title");
  const conversationNote = byId("conversation-note");
  const messageList = byId("messages");
  const announcement = byId("announcement");
  const answerCard = byId("answer-card");
  const answer = byId("answer");

  const numbers = new Intl.NumberFormat();
  const shortDates = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
  const longDates = new Intl.DateTimeFormat(undefined, { dateStyle: "long", timeStyle: "short" });

  let filters = { q: "", mode: "keyword", year: null, box: "" };
  let queryRequest;
  let threadRequest;
  let offset = 0;
  let activeButton;
  let expansion;

  function element(tag, className = "", content = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = content;
    return node;
  }

  function dateNode(value, withTime = false) {
    const time = element("time");
    if (!value) return time;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      time.textContent = value;
    } else {
      time.dateTime = date.toISOString();
      time.textContent = (withTime ? longDates : shortDates).format(date);
    }
    return time;
  }

  function note(node, value) {
    node.textContent = value;
    node.hidden = !value;
  }

  function countLabel(count, singular) {
    return numbers.format(count) + " " + singular + (count === 1 ? "" : "s");
  }

  function renderYears(years) {
    const focusedYear = yearBars.contains(document.activeElement) ? document.activeElement.dataset.year : null;
    const sortedYears = [...years].sort((a, b) => Number(a.year) - Number(b.year));
    const maxCount = sortedYears.reduce((max, year) => Math.max(max, Number(year.count)), 1);
    let restoreFocus;
    const buttons = sortedYears.map(({ year, count }) => {
      const button = element("button", "year-button");
      button.type = "button";
      button.dataset.year = String(year);
      button.setAttribute("aria-pressed", String(String(year) === String(filters.year)));
      button.setAttribute("aria-label", String(year) + ", " + countLabel(Number(count), "message"));
      button.title = countLabel(Number(count), "message");
      const bar = element("span", "bar");
      bar.dataset.level = String(Math.ceil(Number(count) / maxCount * 10));
      bar.setAttribute("aria-hidden", "true");
      button.append(bar, element("span", "", String(year)));
      button.addEventListener("click", () => setYear(year));
      if (button.dataset.year === focusedYear) restoreFocus = button;
      return button;
    });
    yearBars.replaceChildren(...buttons);
    const rail = yearBars.parentElement;
    rail.classList.toggle("overflowing", rail.scrollWidth > rail.clientWidth);
    allYears.setAttribute("aria-pressed", String(filters.year === null));
    note(yearEmpty, years.length ? "" : "No years found.");
    if (focusedYear !== null) (restoreFocus || allYears).focus({ preventScroll: true });
  }

  function renderBoxes(boxes) {
    const options = [new Option("All mailboxes", "")];
    for (const { box, count } of boxes) {
      if (box) options.push(new Option(box + " (" + numbers.format(count) + ")", box));
    }
    if (filters.box && !boxes.some(({ box }) => box === filters.box)) {
      options.push(new Option(filters.box, filters.box));
    }
    mailbox.replaceChildren(...options);
    mailbox.value = filters.box;
  }

  function renderResult(item) {
    const itemNode = element("li");
    const button = element("button", "result-button");
    button.type = "button";
    button.setAttribute("aria-controls", "conversation");
    const meta = element("span", "result-meta");
    meta.append(element("strong", "", item.sender || "Unknown sender"), dateNode(item.date));
    button.append(meta, element("span", "result-subject", item.subject || "(No subject)"));
    if (item.snippet) button.append(element("span", "result-snippet", item.snippet));
    button.addEventListener("click", () => openConversation(item, button));
    itemNode.append(button);
    return itemNode;
  }

  function renderMessage(item) {
    const message = element("article", "message");
    const sender = element("h3", "", item.sender || "Unknown sender");
    const meta = element("div", "message-meta");
    const recipients = Array.isArray(item.recipients) ? item.recipients.join(", ") : item.recipients;
    if (recipients) meta.append(element("p", "", "To: " + recipients));
    if (item.date) meta.append(dateNode(item.date, true));
    if (item.box) meta.append(element("p", "", item.box));
    message.append(sender, meta, element("p", "message-body", item.body || "This message has no text."));
    return message;
  }

  function closeConversation(restoreFocus = false) {
    threadRequest?.abort();
    threadRequest = undefined;
    workspace.dataset.reading = "false";
    backButton.hidden = true;
    conversation.removeAttribute("aria-busy");
    conversationTitle.textContent = "Conversation";
    messageList.replaceChildren();
    note(conversationNote, "Select a message to read the conversation.");
    activeButton?.removeAttribute("aria-current");
    if (restoreFocus) activeButton?.focus();
    activeButton = undefined;
  }

  async function openConversation(item, button) {
    threadRequest?.abort();
    const request = new AbortController();
    threadRequest = request;
    activeButton?.removeAttribute("aria-current");
    activeButton = button;
    button.setAttribute("aria-current", "true");
    workspace.dataset.reading = "true";
    backButton.hidden = false;
    conversationTitle.textContent = item.subject || "(No subject)";
    conversation.setAttribute("aria-busy", "true");
    messageList.replaceChildren();
    note(conversationNote, "Loading conversation…");
    conversation.scrollTop = 0;
    conversationTitle.focus();

    let start = 0;
    const next = element("button", "more-button", "Read later messages");
    next.type = "button";
    next.addEventListener("click", page);
    async function page() {
      next.disabled = true;
      conversation.setAttribute("aria-busy", "true");
      try {
        const path = "/api/thread/" + encodeURIComponent(item.thread) + "?offset=" + start;
        const response = await fetch(path, { signal: request.signal });
        if (!response.ok) throw new Error("Conversation request failed");
        const { items, more } = await response.json();
        if (request.signal.aborted) return;
        next.remove();
        const messages = items.map(renderMessage);
        messageList.append(...messages);
        if (start && messages.length) {
          messages[0].tabIndex = -1;
          messages[0].focus();
        }
        start += items.length;
        if (more) messageList.append(next);
        note(conversationNote, start ? "" : "This conversation is empty.");
        announcement.textContent = countLabel(start, "message") + " loaded.";
      } catch {
        if (request.signal.aborted) return;
        note(conversationNote, "Couldn’t load the conversation. Try again.");
        next.textContent = "Retry";
        messageList.append(next);
      } finally {
        next.disabled = false;
        if (!request.signal.aborted) conversation.removeAttribute("aria-busy");
      }
    }
    await page();
  }

  async function loadResults(append = false) {
    queryRequest?.abort();
    const request = new AbortController();
    queryRequest = request;
    const focusNewResult = append && document.activeElement === moreButton;

    if (!append) {
      closeConversation();
      results.replaceChildren();
      offset = 0;
      resultCount.textContent = "";
      answerCard.hidden = true;
      note(resultNote, "Loading messages…");
      moreButton.hidden = true;
    }
    results.setAttribute("aria-busy", "true");
    moreButton.disabled = true;

    try {
      const response = await fetch("/api/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...filters, offset, expansion: append ? expansion : undefined }),
        signal: request.signal
      });
      if (!response.ok) throw new Error("Search request failed");
      const data = await response.json();
      if (request.signal.aborted) return;

      if (!append) {
        expansion = data.expansion;
        renderYears(data.years);
        renderBoxes(data.boxes);
        if (filters.mode === "ask" && typeof data.answer === "string" && data.answer.trim()) {
          answer.textContent = data.answer;
          answerCard.hidden = false;
        }
      }
      const newResults = data.items.map(renderResult);
      results.append(...newResults);
      offset += newResults.length;
      if (focusNewResult && [document.body, moreButton].includes(document.activeElement)) {
        newResults[0]?.firstElementChild.focus();
      }
      moreButton.hidden = !data.more || !newResults.length;
      resultCount.textContent = offset ? countLabel(offset, "message") + " shown" : "";
      note(resultNote, offset ? "" : "No messages found. Try a different search or clear a filter.");
      announcement.textContent = offset ? resultCount.textContent : "No messages found.";
    } catch {
      if (request.signal.aborted) return;
      const message = append ? "Couldn’t load more messages. Try again." : "Couldn’t load messages. Try searching again.";
      note(resultNote, message);
      announcement.textContent = message;
      if (!append && !yearBars.childElementCount) note(yearEmpty, "Years unavailable.");
    } finally {
      if (!request.signal.aborted) {
        results.removeAttribute("aria-busy");
        moreButton.disabled = false;
      }
    }
  }

  function setYear(year) {
    if (String(filters.year) === String(year)) return;
    filters = { ...filters, year };
    allYears.setAttribute("aria-pressed", String(year === null));
    for (const button of yearBars.children) {
      button.setAttribute("aria-pressed", String(button.dataset.year === String(year)));
    }
    loadResults();
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    filters = { ...filters, q: query.value.trim(), mode: form.elements.mode.value, box: mailbox.value };
    loadResults();
  });

  form.addEventListener("change", (event) => {
    if (event.target.name === "mode") {
      const mode = form.elements.mode.value;
      query.placeholder = mode === "ask" ? "Ask about your mail" : "Search mail";
    }
    if (event.target === mailbox) {
      filters = { ...filters, box: mailbox.value };
      loadResults();
    }
  });

  allYears.addEventListener("click", () => setYear(null));
  moreButton.addEventListener("click", () => loadResults(true));
  backButton.addEventListener("click", () => closeConversation(true));

  loadResults();
})();
