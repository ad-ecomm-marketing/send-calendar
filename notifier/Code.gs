/**
 * Send Calendar comment notifier (Google Apps Script).
 * The calendar's database calls this web app whenever someone comments.
 * It emails everyone in NOTIFY_TO except the person who wrote the comment,
 * unless that person is listed in COPY_SELF (they also get a copy of their own comments).
 *
 * To change who gets emails: edit NOTIFY_TO below, then
 * Deploy > Manage deployments > pencil icon > Version: New version > Deploy.
 * Each entry is Name=email. The name must match the name that person uses on the calendar.
 */
const NOTIFY_TO = 'Name=person@example.com, Other Name=other@example.com';
const COPY_SELF = '';  // names (comma separated) who also get their own comments
const RUNDOWN_TO = 'person@example.com';  // who gets the Monday rundown email
const CALENDAR_URL = 'https://ad-ecomm-marketing.github.io/send-calendar/';
const DAILY_LIMIT = 60;

function doPost(e) {
  try {
    const d = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (d.kind === 'rundown') {
      MailApp.sendEmail({
        to: RUNDOWN_TO,
        subject: String(d.title || 'Monday rundown').slice(0, 150),
        body: String(d.body || '').slice(0, 8000),
        name: 'eCommerce Send Calendar'
      });
      return out('sent');
    }
    const who = String(d.who || 'Someone').slice(0, 40);
    const body = String(d.body || '').slice(0, 2000);
    const title = String(d.title || 'a calendar item').slice(0, 120);
    const when = d.date ? ' (' + String(d.date).slice(0, 20) + ')' : '';
    const id = String(d.send_id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if (!body) return out('skipped: empty');

    // Simple daily cap so a mistake can never flood inboxes
    const props = PropertiesService.getScriptProperties();
    const today = Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd');
    const used = props.getProperty('day') === today ? Number(props.getProperty('count') || 0) : 0;
    if (used >= DAILY_LIMIT) return out('skipped: daily limit');

    const selfCopy = COPY_SELF.split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(String);
    const to = NOTIFY_TO.split(',').map(function (s) {
      const p = s.split('=');
      return p.length > 1 ? { name: p[0].trim(), email: p[1].trim() } : { name: '', email: p[0].trim() };
    }).filter(function (r) {
      const isAuthor = r.name.toLowerCase() === who.trim().toLowerCase();
      return r.email && (!isAuthor || selfCopy.indexOf(r.name.toLowerCase()) > -1);
    }).map(function (r) { return r.email; });
    if (!to.length) return out('skipped: nobody to notify');

    const link = CALENDAR_URL + (id ? '#item=' + id : '');
    const isProposal = d.kind === 'proposal';
    MailApp.sendEmail({
      to: to.join(','),
      subject: isProposal ? who + ' made a request: ' + title : who + ' commented on ' + title,
      body: isProposal
        ? who + ' made a request: "' + title + '"\n\n' +
          'Request type: ' + String(d.req_type || '').slice(0, 60) + '\n' +
          'Audience: ' + String(d.audience || '').slice(0, 60) + '\n' +
          'Target date: ' + (d.date ? String(d.date).slice(0, 30) : 'Not set') + '\n\n' +
          body + '\n\nReview it: ' + link
        : who + ' commented on "' + title + '"' + when + ':\n\n' + body + '\n\nOpen it: ' + link,
      name: 'eCommerce Send Calendar'
    });
    props.setProperties({ day: today, count: String(used + 1) });
    return out('sent');
  } catch (err) {
    return out('error: ' + err);
  }
}

function out(msg) {
  return ContentService.createTextOutput(msg);
}
