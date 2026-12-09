// How the Overview labels its cost, by the sources whose sessions it counts. No DOM here: the page loads it before
// overview.js (as `window.SessionsCostLabel`), and test/costLabel.test.js requires it as a module.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsCostLabel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /**
   * The cost's label (HTML), tooltip and the chart's sub-label. Claude Code is priced at Claude API prices, Copilot CLI
   * is estimated from the AI credits its logs record, and VS Code Chat logs record no usage, so its sessions count as
   * $0. `shown` is the ids of the sources counted; none means Claude Code alone.
   */
  function costLabel(shown) {
    const ids = new Set(shown || []);
    const claude = !ids.size || ids.has('claude');
    const copilot = ids.has('copilot-cli');
    const chat = ids.has('vscode-chat');
    const sub = !copilot ? 'at Claude API prices' : claude ? 'at Claude API prices and Copilot estimates' : 'estimated from Copilot AI credits';
    if (claude && !copilot && !chat) {
      return { label: 'Cost', title: 'What these sessions would cost at Claude API prices, subagents included', sub };
    }
    const title = [
      claude && 'Claude Code sessions: what they would cost at Claude API prices.',
      copilot &&
        'Copilot CLI sessions: estimated from the AI credits their logs record (1 AI credit = $0.01). Plan allowances, promotional prices and discounts are not taken off.',
      (claude || copilot) && 'Subagents included.',
      chat && 'VS Code Chat logs record no token usage, so its sessions count as $0.',
    ]
      .filter(Boolean)
      .join(' ');
    // With Copilot CLI counted the estimate is named in the label itself: all of it, or the Copilot part of a mix.
    const name = !copilot ? 'Cost' : claude ? 'Cost (Copilot estimated)' : 'Estimated cost';
    return { label: chat ? `${name} <span class="muted">VS Code Chat not counted</span>` : name, title, sub };
  }

  return { costLabel };
});
