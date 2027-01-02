import * as r0 from "./routes/agent/calendar-confirmation/route";
import * as r1 from "./routes/calendar/events/route";
import * as r2 from "./routes/calendar/events/[eventId]/route";
import * as r3 from "./routes/calendar/events/[eventId]/video/route";
import * as r4 from "./routes/calendar/events/[eventId]/resend/route";
import * as r5 from "./routes/calendar/feed/route";
import * as r6 from "./routes/import/calendar/route";
import * as r7 from "./routes/calendar/outbox/failures/route";
import * as r8 from "./routes/calendar/calendars/route";
import * as r9 from "./routes/calendar/calendars/[calendarId]/route";

/** Route handlers by the path they answer under /api, picked up by the build's generated app registry. */
export default {
	"agent/calendar-confirmation": r0,
	"calendar/events": r1,
	"calendar/events/[eventId]": r2,
	"calendar/events/[eventId]/video": r3,
	"calendar/events/[eventId]/resend": r4,
	"calendar/feed": r5,
	"calendar/outbox/failures": r7,
	"calendar/calendars": r8,
	"calendar/calendars/[calendarId]": r9,
	"import/calendar": r6,
};
