import { Hono } from "hono";
import type { AppBindings } from "../../config/app";
import { COLLECTIONS } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { initiateRazorpayRefund } from "../../lib/razorpay";
import { retryFailedRefunds } from "../../lib/refund-retry";
import { cleanupExpiredPendingOrders } from "../../lib/order-cleanup";
import { recordOrderEvent, getOrderEventsSince } from "../../lib/order-events";
import { releaseSlotReservation } from "../../lib/dispatch-windows";
import { sendOrderStatusEmail } from "../../lib/email";
import { getIstDateTime } from "../../lib/order-window";
import {
  adminUpdateOrderStatusSchema,
  adminCancelOrderSchema,
  adminCancelledOrdersQuerySchema,
  reportsQuerySchema,
} from "../../schemas";
import { formatZodErrors, escapeRegex } from "../../utils";
import { getRedisClient, cacheGet, cacheSet, cacheDel, CACHE_KEYS } from "../../lib/redis";
import type { Db } from "mongodb";
import type { OrderDoc, OrderStatus } from "../../types";
import { generateOrderInvoicePdf } from "../../lib/pdf-invoice";

const adminOrderRoutes = new Hono<AppBindings>();

// All admin order endpoints require admin authentication
adminOrderRoutes.use("*", authMiddleware);

// ─── 1. Real-Time Admin SSE Stream ────────────────────────────────


// ─── 1. Real-Time Admin Live Summary (Replaces SSE) ────────────────

/**
 * GET /api/admin/orders/live-summary
 *
 * Lightweight, edge-friendly polling endpoint for the Admin Dashboard.
 * Returns order status counts in a single aggregation and recent events.
 * Eliminates SSE streaming timeouts, isolate resource churn, and connection exhaustion.
 */
adminOrderRoutes.get("/live-summary", async (c) => {
  try {
    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);
    const sinceParam = c.req.query("since");
    const sinceMs = sinceParam ? parseInt(sinceParam, 10) : 0;

    const redis = getRedisClient(c.env);
    let counts: Record<string, number> | null = null;
    if (redis) {
      counts = await cacheGet<Record<string, number>>(redis, CACHE_KEYS.ADMIN_LIVE_SUMMARY);
    }

    const recentEventsPromise = sinceMs > 0 ? getOrderEventsSince(db, sinceMs) : Promise.resolve([]);

    if (!counts) {
      const statusAgg = await ordersCol
        .aggregate<{ _id: string; count: number }>([
          {
            $group: {
              _id: "$status",
              count: { $sum: 1 },
            },
          },
        ])
        .toArray();

      const countMap: Record<string, number> = {};
      for (const item of statusAgg) {
        if (item._id) {
          countMap[item._id] = item.count;
        }
      }

      counts = {
        placed: countMap["placed"] || 0,
        preparing: countMap["preparing"] || 0,
        ready: countMap["ready"] || 0,
        porterBooked:
          (countMap["porter_booked"] || 0) + (countMap["out_for_delivery"] || 0),
        delivered: countMap["delivered"] || 0,
        cancelled:
          (countMap["cancelled_by_customer"] || 0) +
          (countMap["cancelled_by_admin"] || 0),
      };

      if (redis) {
        cacheSet(redis, CACHE_KEYS.ADMIN_LIVE_SUMMARY, counts, 30).catch(() => {});
      }
    }

    const recentEvents = await recentEventsPromise;

    c.header("Cache-Control", "private, no-cache, must-revalidate");

    return c.json({
      success: true,
      counts,
      events: recentEvents.map((ev) => ({
        type: ev.type,
        orderId: ev.orderId,
        orderNumber: ev.orderNumber,
        status: ev.status,
        timestamp: ev.timestamp instanceof Date ? ev.timestamp.toISOString() : ev.timestamp,
        summary: ev.summary,
      })),
      serverTime: Date.now(),
    });
  } catch (err: any) {
    console.error("Admin orders live summary error:", err);
    return c.json(
      { success: false, message: "Failed to fetch live summary" },
      500,
    );
  }
});

/**
 * GET /api/admin/orders/events (Deprecated)
 * Gracefully informs legacy clients that SSE has been retired.
 */
adminOrderRoutes.get("/events", (c) => {
  return c.json(
    {
      success: false,
      message: "SSE stream deprecated. Dashboard uses live-summary polling.",
    },
    410,
  );
});

// ─── 2. List Orders (With Filters & Pagination) ────────────────────

/**
 * GET /api/admin/orders
 *
 * Query params:
 * - status: "placed" | "preparing" | "ready" | etc.
 * - search: search by customer name, phone, or orderNumber
 * - page: page number (default 1)
 * - limit: items per page (default 25)
 */
adminOrderRoutes.get("/", async (c) => {
  try {
    const status = c.req.query("status");
    const dateQuery = c.req.query("date");
    const search = c.req.query("search")?.trim();
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10));
    const limit = Math.min(500, Math.max(1, parseInt(c.req.query("limit") || "100", 10)));
    const skip = (page - 1) * limit;

    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);

    const filter: Record<string, unknown> = {};

    if (status && status !== "all") {
      if (status === "out_for_delivery") {
        filter.status = { $in: ["porter_booked", "out_for_delivery"] };
      } else if (status === "cancelled") {
        filter.status = { $in: ["cancelled_by_customer", "cancelled_by_admin"] };
      } else if (status === "all_with_pending") {
        // Explicitly include all statuses including pending_payment
      } else {
        filter.status = status;
      }
    } else {
      // Default: exclude unpaid abandoned checkouts from the main orders table
      filter.status = { $nin: ["pending_payment", "expired"] };
    }

    if (dateQuery && /^\d{4}-\d{2}-\d{2}$/.test(dateQuery)) {
      const startOfDay = new Date(`${dateQuery}T00:00:00+05:30`);
      const [curY, curM, curD] = dateQuery.split("-").map(Number);
      const nextDay = new Date(Date.UTC(curY!, curM! - 1, curD! + 1));
      const nextY = nextDay.getUTCFullYear();
      const nextM = String(nextDay.getUTCMonth() + 1).padStart(2, "0");
      const nextD = String(nextDay.getUTCDate()).padStart(2, "0");
      const endOfDay = new Date(`${nextY}-${nextM}-${nextD}T00:00:00+05:30`);
      filter.createdAt = { $gte: startOfDay, $lt: endOfDay };
    }

    if (search) {
      const sanitized = escapeRegex(search.slice(0, 100));
      const digitsOnly = search.replace(/\D/g, "");
      const searchConditions: Record<string, unknown>[] = [
        { orderNumber: { $regex: sanitized, $options: "i" } },
        { "customer.name": { $regex: sanitized, $options: "i" } },
      ];
      if (digitsOnly.length > 0) {
        searchConditions.push({ "customer.phone": { $regex: escapeRegex(digitsOnly) } });
      }
      filter.$or = searchConditions;
    }

    const baseDateFilter: Record<string, unknown> = {};
    if (filter.createdAt) {
      baseDateFilter.createdAt = filter.createdAt;
    }

    const [
      orders,
      total,
      allValidCount,
      placedCount,
      preparingCount,
      readyCount,
      outForDeliveryCount,
      deliveredCount,
      cancelledCount,
    ] = await Promise.all([
      ordersCol.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      ordersCol.countDocuments(filter),
      ordersCol.countDocuments({
        ...baseDateFilter,
        status: { $nin: ["pending_payment", "expired"] },
      }),
      ordersCol.countDocuments({ ...baseDateFilter, status: "placed" }),
      ordersCol.countDocuments({ ...baseDateFilter, status: "preparing" }),
      ordersCol.countDocuments({ ...baseDateFilter, status: "ready" }),
      ordersCol.countDocuments({
        ...baseDateFilter,
        status: { $in: ["porter_booked", "out_for_delivery"] },
      }),
      ordersCol.countDocuments({ ...baseDateFilter, status: "delivered" }),
      ordersCol.countDocuments({
        ...baseDateFilter,
        status: { $in: ["cancelled_by_customer", "cancelled_by_admin"] },
      }),
    ]);

    // Fetch total lifetime order counts only for customers on this page
    const userIds = Array.from(
      new Set(orders.map((o) => o.userId).filter((id): id is string => Boolean(id))),
    );
    const customerOrderCounts: Record<string, number> = {};
    if (userIds.length > 0) {
      const countDocs = await ordersCol
        .aggregate<{ _id: string; count: number }>([
          {
            $match: {
              userId: { $in: userIds },
              status: { $nin: ["pending_payment", "expired"] },
            },
          },
          {
            $group: {
              _id: "$userId",
              count: { $sum: 1 },
            },
          },
        ])
        .toArray();
      for (const doc of countDocs) {
        if (doc._id) {
          customerOrderCounts[doc._id] = doc.count;
        }
      }
    }

    const ordersWithCounts = orders.map((order) => ({
      ...order,
      customerOrderCount: order.userId ? (customerOrderCounts[order.userId] ?? 1) : 1,
    }));

    return c.json({
      success: true,
      orders: ordersWithCounts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
      counts: {
        all: allValidCount,
        placed: placedCount,
        preparing: preparingCount,
        ready: readyCount,
        outForDelivery: outForDeliveryCount,
        delivered: deliveredCount,
        cancelled: cancelledCount,
      },
    });
  } catch (error) {
    console.error("Admin list orders error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});



/**
 * POST /api/admin/orders/retry-refunds
 *
 * Explicit trigger (e.g. from admin dashboard button or external cron) to retry all
 * failed or pending refunds for cancelled orders.
 */
adminOrderRoutes.post("/retry-refunds", async (c) => {
  try {
    const db = c.get("db");
    const result = await retryFailedRefunds(db, c.env);
    return c.json({
      success: true,
      message: `Refund retry process completed. Attempted: ${result.attempted}, Succeeded: ${result.succeeded}, Failed: ${result.failed}`,
      ...result,
    });
  } catch (error) {
    console.error("Retry refunds error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

/**
 * POST /api/admin/orders/cleanup-expired
 *
 * Explicit trigger (e.g. from admin dashboard button) to expire abandoned checkouts (> 15 minutes)
 * and release their dispatch slot holds.
 */
adminOrderRoutes.post("/cleanup-expired", async (c) => {
  try {
    const db = c.get("db");
    const result = await cleanupExpiredPendingOrders(db);
    return c.json({
      success: true,
      message: `Cleaned up ${result.expiredCount} expired orders and released ${result.slotsReleased} slot holds.`,
      result,
    });
  } catch (error) {
    console.error("Cleanup expired orders error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

// ─── 3. View Cancelled Orders (Auto & Manual Refunds) ─────────────

function getIstMonthStart(year: number, month1Based: number): Date {
  const d = new Date(Date.UTC(year, month1Based - 1, 1));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return new Date(`${y}-${m}-01T00:00:00+05:30`);
}

function formatIstMonthLabel(year: number, month1Based: number): string {
  const mStr = String(month1Based).padStart(2, "0");
  return new Date(`${year}-${mStr}-01T12:00:00+05:30`).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    month: "long",
    year: "numeric",
  });
}

function getCancelledOrdersDateRange(
  period: "monthly" | "30d" | "quarterly" | "yearly" | "all",
  month?: string,
): { start?: Date; end?: Date; periodLabel: string } {
  if (month) {
    const yearNum = parseInt(month.slice(0, 4), 10);
    const monthNum = parseInt(month.slice(5, 7), 10);
    return {
      start: getIstMonthStart(yearNum, monthNum),
      end: getIstMonthStart(yearNum, monthNum + 1),
      periodLabel: formatIstMonthLabel(yearNum, monthNum),
    };
  }

  if (period === "all") {
    return { periodLabel: "All Time" };
  }

  const { dateStr } = getIstDateTime();
  const curYearNum = parseInt(dateStr.slice(0, 4), 10);
  const curMonthNum = parseInt(dateStr.slice(5, 7), 10);

  if (period === "quarterly") {
    const quarterIndex = Math.floor((curMonthNum - 1) / 3);
    const quarterStartMonth = quarterIndex * 3 + 1;
    const quarterRanges = ["Jan – Mar", "Apr – Jun", "Jul – Sep", "Oct – Dec"];
    return {
      start: getIstMonthStart(curYearNum, quarterStartMonth),
      end: getIstMonthStart(curYearNum, quarterStartMonth + 3),
      periodLabel: `Q${quarterIndex + 1} ${curYearNum} (${quarterRanges[quarterIndex]})`,
    };
  }

  if (period === "yearly") {
    return {
      start: getIstMonthStart(curYearNum, 1),
      end: getIstMonthStart(curYearNum + 1, 1),
      periodLabel: String(curYearNum),
    };
  }

  return {
    start: getIstMonthStart(curYearNum, curMonthNum),
    end: getIstMonthStart(curYearNum, curMonthNum + 1),
    periodLabel: formatIstMonthLabel(curYearNum, curMonthNum),
  };
}

/**
 * GET /api/admin/orders/cancelled
 *
 * Displays all cancelled orders along with Razorpay refund progress.
 */
adminOrderRoutes.get("/cancelled", async (c) => {
  try {
    const parsed = adminCancelledOrdersQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json(
        {
          success: false,
          message: "Invalid query parameters",
          errors: formatZodErrors(parsed.error),
        },
        400,
      );
    }

    const { period, month } = parsed.data;
    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);

    const { start, end, periodLabel } = getCancelledOrdersDateRange(period, month);
    const filter: Record<string, any> = {
      status: { $in: ["cancelled_by_customer", "cancelled_by_admin"] },
    };

    if (start && end) {
      filter.createdAt = { $gte: start, $lt: end };
    }

    const [cancelledOrders, statsAgg] = await Promise.all([
      ordersCol
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(200)
        .toArray(),
      ordersCol
        .aggregate<{ totalCount: number; totalRefunded: number }>([
          { $match: filter },
          {
            $group: {
              _id: null,
              totalCount: { $sum: 1 },
              totalRefunded: { $sum: { $ifNull: ["$refund.amount", 0] } },
            },
          },
        ])
        .toArray(),
    ]);

    const stats = statsAgg[0] || { totalCount: 0, totalRefunded: 0 };

    return c.json({
      success: true,
      period,
      ...(month ? { month } : {}),
      periodLabel,
      cancelledOrders,
      count: stats.totalCount,
      totalRefundedAmount: stats.totalRefunded,
    });
  } catch (error) {
    console.error("Admin cancelled orders error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

// ─── 4. Monthly Reports (Revenue & Top Products) ───────────────────

/**
 * GET /api/admin/orders/reports
 *
 * Query params:
 *   ?period=this_week | this_month | last_month (defaults to this_month)
 *   ?month=YYYY-MM (legacy support for specific month)
 * Aggregates revenue, order volume, cancellation rates, daily timeline points, and top products.
 */
adminOrderRoutes.get("/reports", async (c) => {
  try {
    const dateQuery = c.req.query("date");
    const monthQuery = c.req.query("month");
    const periodQuery = c.req.query("period") as
      | "this_week"
      | "this_month"
      | "last_month"
      | "this_year"
      | undefined;
    const parsed = reportsQuerySchema.safeParse({ date: dateQuery, month: monthQuery, period: periodQuery });

    if (!parsed.success) {
      return c.json(
        {
          success: false,
          message: "Invalid query parameters.",
          errors: formatZodErrors(parsed.error),
        },
        400,
      );
    }

    const { dateStr } = getIstDateTime();
    const targetDate = parsed.data.date;
    const period = parsed.data.period || (parsed.data.month || targetDate ? undefined : "this_month");
    const targetMonth = parsed.data.month || dateStr.slice(0, 7);

    let start: Date;
    let end: Date;
    let periodKey: string;
    let periodLabel: string;
    const daysList: Array<{ date: string; label: string }> = [];

    const MONTH_NAMES = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    if (targetDate) {
      periodKey = "day";
      start = new Date(`${targetDate}T00:00:00+05:30`);
      const [curY, curM, curD] = targetDate.split("-").map(Number);
      const nextDayDate = new Date(Date.UTC(curY!, curM! - 1, curD! + 1));
      const nextY = nextDayDate.getUTCFullYear();
      const nextM = String(nextDayDate.getUTCMonth() + 1).padStart(2, "0");
      const nextD = String(nextDayDate.getUTCDate()).padStart(2, "0");
      end = new Date(`${nextY}-${nextM}-${nextD}T00:00:00+05:30`);

      for (let h = 0; h < 24; h++) {
        const hourStr = String(h).padStart(2, "0");
        const hour12 = h === 0 ? "12 AM" : h < 12 ? `${h} AM` : h === 12 ? "12 PM" : `${h - 12} PM`;
        daysList.push({
          date: `${hourStr}:00`,
          label: hour12,
        });
      }

      const dayObj = new Date(`${targetDate}T12:00:00+05:30`);
      const fullDayName = dayObj.toLocaleDateString("en-IN", {
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
      });
      periodLabel = fullDayName;
    } else if (period === "this_week") {
      periodKey = "this_week";
      const [curY, curM, curD] = dateStr.split("-").map(Number);
      const todayDate = new Date(Date.UTC(curY!, curM! - 1, curD!));
      const dayOfWeek = todayDate.getUTCDay(); // 0 is Sun, 1 is Mon...
      const diffToMonday = (dayOfWeek + 6) % 7;
      const mondayDate = new Date(todayDate);
      mondayDate.setUTCDate(todayDate.getUTCDate() - diffToMonday);

      for (let i = 0; i < 7; i++) {
        const d = new Date(mondayDate);
        d.setUTCDate(mondayDate.getUTCDate() + i);
        const yyyy = d.getUTCFullYear();
        const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(d.getUTCDate()).padStart(2, "0");
        const ds = `${yyyy}-${mm}-${dd}`;
        daysList.push({
          date: ds,
          label: `${DAY_NAMES[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}`,
        });
      }

      start = new Date(`${daysList[0]!.date}T00:00:00+05:30`);
      const nextMon = new Date(mondayDate);
      nextMon.setUTCDate(mondayDate.getUTCDate() + 7);
      const nextMonStr = `${nextMon.getUTCFullYear()}-${String(nextMon.getUTCMonth() + 1).padStart(2, "0")}-${String(nextMon.getUTCDate()).padStart(2, "0")}`;
      end = new Date(`${nextMonStr}T00:00:00+05:30`);

      const startLabel = daysList[0]!.label.split(", ")[1];
      const endLabel = daysList[6]!.label.split(", ")[1];
      periodLabel = `This Week (${startLabel} – ${endLabel})`;
    } else if (period === "last_month") {
      periodKey = "last_month";
      const curMonthNum = parseInt(dateStr.slice(5, 7), 10);
      const curYearNum = parseInt(dateStr.slice(0, 4), 10);
      const prevYear = curMonthNum === 1 ? curYearNum - 1 : curYearNum;
      const prevMonth = curMonthNum === 1 ? 12 : curMonthNum - 1;
      const prevMonthStr = `${prevYear}-${String(prevMonth).padStart(2, "0")}`;

      start = new Date(`${prevMonthStr}-01T00:00:00+05:30`);
      end = new Date(`${curYearNum}-${String(curMonthNum).padStart(2, "0")}-01T00:00:00+05:30`);

      const daysInPrevMonth = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
      for (let i = 1; i <= daysInPrevMonth; i++) {
        const ds = `${prevMonthStr}-${String(i).padStart(2, "0")}`;
        daysList.push({
          date: ds,
          label: `${i} ${MONTH_NAMES[prevMonth - 1]}`,
        });
      }

      const fullMonthName = new Date(`${prevMonthStr}-01T12:00:00+05:30`).toLocaleDateString("en-IN", {
        month: "long",
        year: "numeric",
      });
      periodLabel = `Last Month (${fullMonthName})`;
    } else if (period === "this_year") {
      periodKey = "this_year";
      const curYearNum = parseInt(dateStr.slice(0, 4), 10);
      start = new Date(`${curYearNum}-01-01T00:00:00+05:30`);
      end = new Date(`${curYearNum + 1}-01-01T00:00:00+05:30`);

      for (let m = 1; m <= 12; m++) {
        const monthStr = `${curYearNum}-${String(m).padStart(2, "0")}`;
        daysList.push({
          date: monthStr,
          label: `${MONTH_NAMES[m - 1]} ${curYearNum}`,
        });
      }

      periodLabel = `This Year (${curYearNum})`;
    } else {
      periodKey = period === "this_month" ? "this_month" : "custom_month";
      const monthToUse = targetMonth;
      const curMonthNum = parseInt(monthToUse.slice(5, 7), 10);
      const curYearNum = parseInt(monthToUse.slice(0, 4), 10);
      const nextYear = curMonthNum === 12 ? curYearNum + 1 : curYearNum;
      const nextMonth = curMonthNum === 12 ? 1 : curMonthNum + 1;
      const nextMonthStr = `${nextYear}-${String(nextMonth).padStart(2, "0")}`;

      start = new Date(`${monthToUse}-01T00:00:00+05:30`);
      end = new Date(`${nextMonthStr}-01T00:00:00+05:30`);

      const daysInMonth = new Date(Date.UTC(curYearNum, curMonthNum, 0)).getUTCDate();
      for (let i = 1; i <= daysInMonth; i++) {
        const ds = `${monthToUse}-${String(i).padStart(2, "0")}`;
        daysList.push({
          date: ds,
          label: `${i} ${MONTH_NAMES[curMonthNum - 1]}`,
        });
      }

      const fullMonthName = new Date(`${monthToUse}-01T12:00:00+05:30`).toLocaleDateString("en-IN", {
        month: "long",
        year: "numeric",
      });
      periodLabel = period === "this_month" ? `This Month (${fullMonthName})` : fullMonthName;
    }

    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);

    const dateMatch = {
      createdAt: { $gte: start, $lt: end },
    };

    const timelineFormat = targetDate ? "%H:00" : period === "this_year" ? "%Y-%m" : "%Y-%m-%d";

    const [
      revenueAgg,
      topProductsAgg,
      totalOrdersCount,
      cancelledOrdersCount,
      timelineRevenueAgg,
      timelineCancelledAgg,
    ] = await Promise.all([
      // Revenue sum for non-cancelled orders
      ordersCol
        .aggregate([
          {
            $match: {
              ...dateMatch,
              status: {
                $nin: [
                  "cancelled_by_customer",
                  "cancelled_by_admin",
                  "pending_payment",
                  "expired",
                ],
              },
            },
          },
          {
            $group: {
              _id: null,
              totalRevenue: { $sum: "$totalAmount" },
              avgOrderValue: { $avg: "$totalAmount" },
              count: { $sum: 1 },
            },
          },
        ])
        .toArray(),

      // Top products sold
      ordersCol
        .aggregate([
          {
            $match: {
              ...dateMatch,
              status: {
                $nin: [
                  "cancelled_by_customer",
                  "cancelled_by_admin",
                  "pending_payment",
                  "expired",
                ],
              },
            },
          },
          { $unwind: "$items" },
          {
            $group: {
              _id: "$items.productId",
              productName: { $first: "$items.productName" },
              quantitySold: { $sum: "$items.quantity" },
              revenueGenerated: { $sum: "$items.subtotal" },
            },
          },
          { $sort: { quantitySold: -1 } },
          { $limit: 10 },
        ])
        .toArray(),

      ordersCol.countDocuments({
        ...dateMatch,
        status: { $nin: ["pending_payment", "expired"] },
      }),
      ordersCol.countDocuments({
        ...dateMatch,
        status: { $in: ["cancelled_by_customer", "cancelled_by_admin"] },
      }),

      // Daily or monthly revenue & paid orders in IST
      ordersCol
        .aggregate([
          {
            $match: {
              ...dateMatch,
              status: {
                $nin: [
                  "cancelled_by_customer",
                  "cancelled_by_admin",
                  "pending_payment",
                  "expired",
                ],
              },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: timelineFormat,
                  date: "$createdAt",
                  timezone: "Asia/Kolkata",
                },
              },
              revenue: { $sum: "$totalAmount" },
              orders: { $sum: 1 },
            },
          },
        ])
        .toArray(),

      // Daily or monthly cancelled orders in IST
      ordersCol
        .aggregate([
          {
            $match: {
              ...dateMatch,
              status: { $in: ["cancelled_by_customer", "cancelled_by_admin"] },
            },
          },
          {
            $group: {
              _id: {
                $dateToString: {
                  format: timelineFormat,
                  date: "$createdAt",
                  timezone: "Asia/Kolkata",
                },
              },
              cancelledOrders: { $sum: 1 },
            },
          },
        ])
        .toArray(),
    ]);

    const stats = revenueAgg[0] || { totalRevenue: 0, avgOrderValue: 0, count: 0 };
    const revMap = new Map(timelineRevenueAgg.map((r: any) => [r._id, r]));
    const canMap = new Map(timelineCancelledAgg.map((c: any) => [c._id, c]));

    const timeline = daysList.map((d) => {
      const r = revMap.get(d.date) as any;
      const can = canMap.get(d.date) as any;
      return {
        date: d.date,
        label: d.label,
        revenue: r ? Math.round(r.revenue) : 0,
        orders: r ? r.orders : 0,
        cancelledOrders: can ? can.cancelledOrders : 0,
      };
    });

    return c.json({
      success: true,
      period: periodKey,
      periodLabel,
      dateRange: {
        start: daysList[0]?.date || "",
        end: daysList[daysList.length - 1]?.date || "",
      },
      month: targetMonth,
      summary: {
        totalRevenue: Math.round(stats.totalRevenue),
        avgOrderValue: Math.round(stats.avgOrderValue),
        paidOrdersCount: stats.count,
        totalOrdersCount,
        cancelledOrdersCount,
      },
      timeline,
      topProducts: topProductsAgg.map((p) => ({
        productId: p._id,
        productName: p.productName,
        quantitySold: p.quantitySold,
        revenueGenerated: Math.round(p.revenueGenerated),
      })),
    });
  } catch (error) {
    console.error("Admin reports error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

// ─── 5. Get Single Order ──────────────────────────────────────────

/**
 * GET /api/admin/orders/:orderId
 *
 * Full order details for the dashboard modal.
 */
adminOrderRoutes.get("/:orderId", async (c) => {
  try {
    const orderId = c.req.param("orderId");
    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);

    const order = await ordersCol.findOne({ id: orderId });
    if (!order) {
      return c.json({ success: false, message: "Order not found" }, 404);
    }

    return c.json({ success: true, order });
  } catch (error) {
    console.error("Admin get order error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

// ─── 6. Print Bill / Receipt Data ─────────────────────────────────

/**
 * GET /api/admin/orders/:orderId/bill
 *
 * Formatted invoice / receipt payload suitable for kitchen thermal printer.
 */
adminOrderRoutes.get("/:orderId/bill", async (c) => {
  try {
    const orderId = c.req.param("orderId");
    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);

    const order = await ordersCol.findOne({ id: orderId });
    if (!order) {
      return c.json({ success: false, message: "Order not found" }, 404);
    }

    const bill = {
      restaurant: {
        name: "Nepali Tales",
        tagline: "Authentic Nepali Delicacies",
        address: c.env.KITCHEN_ADDRESS || "Metropolis Rivera, Shop No 10, Kasarvadavali, Opp to Laxmi Narayan Mandir, 400615",
        phone: c.env.KITCHEN_PHONE || "917678097659",
      },
      order: {
        orderNumber: order.orderNumber,
        invoiceNumber: order.orderNumber,
        orderId: order.id,
        date: order.createdAt,
        status: order.status,
        orderType: order.orderType || "delivery",
        dispatchDate: order.dispatchDate,
        dispatchSlot: order.dispatchSlot?.label,
        notes: order.notes?.trim() || undefined,
      },
      customer: {
        name: order.customer.name,
        phone: order.customer.phone,
        email: order.customer.email,
        deliveryAddress:
          order.deliveryAddress?.borzoFormat?.address ||
          order.deliveryAddress?.street ||
          "Thane, Maharashtra",
        note:
          order.deliveryAddress?.borzoFormat?.note ||
          order.deliveryAddress?.landmark ||
          "",
      },
      items: order.items.map((i) => ({
        name: i.productName,
        price: i.price,
        quantity: i.quantity,
        total: i.subtotal,
        addons: i.addons?.map((a) => ({
          name: a.name,
          price: a.price,
          quantity: a.quantity,
          total: a.subtotal,
        })),
      })),
      totals: {
        subtotal: order.itemTotal,
        deliveryFee: order.deliveryFee,
        discount: order.discount,
        grandTotal: order.totalAmount,
      },
      payment: {
        mode: order.payment.provider.toUpperCase(),
        status: order.payment.status.toUpperCase(),
        transactionId: order.payment.razorpayPaymentId || "N/A",
      },
    };

    return c.json({ success: true, bill });
  } catch (error) {
    console.error("Admin print bill error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

// ─── 6b. Download PDF Invoice ──────────────────────────────────────

/**
 * GET /api/admin/orders/:orderId/invoice.pdf
 *
 * Stream official PDF invoice document for download or printing.
 */
adminOrderRoutes.get("/:orderId/invoice.pdf", async (c) => {
  try {
    const orderId = c.req.param("orderId");
    const db = c.get("db");
    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);

    const order = await ordersCol.findOne({ id: orderId });
    if (!order) {
      return c.json({ success: false, message: "Order not found" }, 404);
    }

    const pdfBytes = await generateOrderInvoicePdf(order, { includePrices: false });

    return new Response(pdfBytes, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="Invoice_${order.orderNumber}.pdf"`,
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (error) {
    console.error("Generate invoice PDF error:", error);
    return c.json({ success: false, message: "Failed to generate invoice PDF" }, 500);
  }
});

// ─── 7. Update Status (Marking "ready" triggers Auto-Porter!) ──────

/**
 * PATCH /api/admin/orders/:orderId/status
 *
 * Updates order workflow status.
 * CRITICAL FLOW: When admin sets status to "ready", it AUTOMATICALLY
 * triggers Borzo Porter courier booking from Cloud Kitchen to Customer!
 */
adminOrderRoutes.patch("/:orderId/status", async (c) => {
  try {
    const orderId = c.req.param("orderId");
    const body = await c.req.json();
    const parsed = adminUpdateOrderStatusSchema.safeParse(body);

    if (!parsed.success) {
      return c.json(
        {
          success: false,
          message: "Invalid status update data",
          errors: formatZodErrors(parsed.error),
        },
        400,
      );
    }

    const targetStatus = parsed.data.status;
    const note = parsed.data.note;
    const db = c.get("db");
    const isDev = c.env.NODE_ENV === "development";

    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);
    const order = await ordersCol.findOne({ id: orderId });

    if (!order) {
      return c.json({ success: false, message: "Order not found" }, 404);
    }

    const now = new Date();

    const orderType = order.orderType || "delivery";

    if (targetStatus === "out_for_delivery" && orderType === "pickup") {
      return c.json(
        { success: false, message: "Pickup orders cannot be marked out for delivery" },
        400,
      );
    }

    // Food is marked ready (both pickup and delivery)
    if (targetStatus === "ready") {
      const isPickup = orderType === "pickup";
      const readyNote = note || (isPickup ? "Order is ready for pickup at the kitchen" : "Order is freshly prepared and packed for delivery");

      await ordersCol.updateOne(
        { id: orderId },
        {
          $set: { status: "ready", updatedAt: now },
          $push: {
            timeline: {
              status: "ready",
              timestamp: now,
              note: readyNote,
            },
          } as any,
        },
      );

      const updated = await ordersCol.findOne({ id: orderId });
      if (order.customer?.email) {
        const readyEmailPromise = sendOrderStatusEmail({
          order: updated || order,
          status: "ready",
          note,
          apiKey: c.env.RESEND_API_KEY,
          fromEmail: c.env.RESEND_FROM_EMAIL,
          isDevelopment: isDev,
        }).catch((e) => console.error("Failed to send order ready email:", e));

        if (c.executionCtx?.waitUntil) {
          c.executionCtx.waitUntil(readyEmailPromise);
        } else {
          void readyEmailPromise;
        }
      }

      await recordOrderEvent(db, {
        type: "order_status_updated",
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: "ready",
        summary: { orderType },
      });

      const redis = getRedisClient(c.env);
      if (redis) {
        cacheDel(redis, CACHE_KEYS.ADMIN_LIVE_SUMMARY).catch(() => {});
      }

      return c.json({
        success: true,
        message: isPickup
          ? "Order marked ready for pickup. Customer has been emailed."
          : "Order marked ready.",
        order: updated,
      });
    }

    // Standard status update (preparing, out_for_delivery, delivered)
    const updateSet: Record<string, unknown> = {
      status: targetStatus,
      updatedAt: now,
    };
    let cleanTrackingUrl = parsed.data.trackingUrl?.trim();
    if (cleanTrackingUrl && !/^(https?:\/\/|tel:|mailto:)/i.test(cleanTrackingUrl)) {
      if (/^\+?\d{10,15}$/.test(cleanTrackingUrl.replace(/[\s-]/g, ""))) {
        cleanTrackingUrl = `tel:${cleanTrackingUrl.replace(/[\s-]/g, "")}`;
      } else {
        cleanTrackingUrl = `https://${cleanTrackingUrl}`;
      }
    }
    if (cleanTrackingUrl) {
      updateSet["borzo.trackingUrl"] = cleanTrackingUrl;
    }

    await ordersCol.updateOne(
      { id: orderId },
      {
        $set: updateSet,
        $push: {
          timeline: {
            status: targetStatus,
            timestamp: now,
            note: note || (cleanTrackingUrl ? `Dispatched via courier with tracking: ${cleanTrackingUrl}` : `Status changed to ${targetStatus}`),
          },
        } as any,
      },
    );

    const updated = await ordersCol.findOne({ id: orderId });

    // Send order status update email to customer via Resend in background
    if (order.customer?.email) {
      const statusEmailPromise = sendOrderStatusEmail({
        order: updated || order,
        status: targetStatus,
        trackingUrl: cleanTrackingUrl || updated?.borzo?.trackingUrl || order.borzo?.trackingUrl,
        note,
        apiKey: c.env.RESEND_API_KEY,
        fromEmail: c.env.RESEND_FROM_EMAIL,
        isDevelopment: isDev,
      }).catch((e) => console.error("Failed to send status update email:", e));

      if (c.executionCtx?.waitUntil) {
        c.executionCtx.waitUntil(statusEmailPromise);
      } else {
        void statusEmailPromise;
      }
    }

    await recordOrderEvent(db, {
      type: "order_status_updated",
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: targetStatus,
    });

    const redis = getRedisClient(c.env);
    if (redis) {
      cacheDel(redis, CACHE_KEYS.ADMIN_LIVE_SUMMARY).catch(() => {});
    }

    return c.json({
      success: true,
      message: `Order status updated to '${targetStatus}'`,
      order: updated,
    });
  } catch (error) {
    console.error("Admin update status error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

// ─── 8. Admin Cancel Order (With Manual Refund Note) ───────────────

/**
 * POST /api/admin/orders/:orderId/cancel
 *
 * Admin cancels any confirmed order.
 * Requires cancellation reason and manual refund selection (full, partial, or decline).
 */
adminOrderRoutes.post("/:orderId/cancel", async (c) => {
  try {
    const orderId = c.req.param("orderId");
    const body = await c.req.json();
    const parsed = adminCancelOrderSchema.safeParse(body);

    if (!parsed.success) {
      return c.json(
        {
          success: false,
          message: "Invalid cancellation data",
          errors: formatZodErrors(parsed.error),
        },
        400,
      );
    }

    const { reason, refundType, refundAmount, notes } = parsed.data;
    const db = c.get("db");
    const isDev = c.env.NODE_ENV === "development";

    const ordersCol = db.collection<OrderDoc>(COLLECTIONS.ORDERS);
    const order = await ordersCol.findOne({ id: orderId });

    if (!order) {
      return c.json({ success: false, message: "Order not found" }, 404);
    }

    let refundResult = null;
    const effectiveRefundAmount =
      refundType === "full"
        ? order.totalAmount
        : refundType === "partial"
          ? refundAmount!
          : 0;

    // Process Razorpay refund if requested
    if (
      refundType !== "decline" &&
      order.payment.status === "paid" &&
      order.payment.razorpayPaymentId
    ) {
      refundResult = await initiateRazorpayRefund({
        paymentId: order.payment.razorpayPaymentId,
        amountInInr: effectiveRefundAmount,
        reason,
        keyId: c.env.RAZORPAY_KEY_ID,
        keySecret: c.env.RAZORPAY_KEY_SECRET,
        isDevelopment: isDev,
      });
    }

    const now = new Date();
    await ordersCol.updateOne(
      { id: orderId },
      {
        $set: {
          status: "cancelled_by_admin",
          refund: {
            status:
              refundType === "decline"
                ? "declined"
                : refundResult?.success
                  ? "refunded"
                  : "failed",
            amount: effectiveRefundAmount,
            type: refundType,
            reason,
            razorpayRefundId: refundResult?.refundId,
            refundedAt: refundResult?.success ? now : undefined,
            error: refundResult?.error,
            notes,
          },
          updatedAt: now,
        },
        $push: {
          timeline: {
            status: "cancelled_by_admin",
            timestamp: now,
            note: `Admin cancelled order. Reason: ${reason}. Refund: ${refundType} (₹${effectiveRefundAmount})`,
          },
        } as any,
      },
    );

    // Release dispatch slot reservation so it becomes available again
    if (order.dispatchDate && order.dispatchSlot?.id) {
      await releaseSlotReservation(db, {
        dateStr: order.dispatchDate,
        slotId: order.dispatchSlot.id,
        orderId: order.id,
      });
    }

    const updated = await ordersCol.findOne({ id: orderId });

    // Send cancellation notice to customer and kitchen admin via Resend in background
    const adminCancelEmailPromise = sendOrderStatusEmail({
      order: updated || order,
      status: "cancelled_by_admin",
      note: `Order cancelled by kitchen. Reason: ${reason}. Refund: ₹${effectiveRefundAmount}`,
      apiKey: c.env.RESEND_API_KEY,
      fromEmail: c.env.RESEND_FROM_EMAIL,
      adminEmail: c.env.ADMIN_NOTIFICATION_EMAIL,
      isDevelopment: isDev,
    }).catch((e) => console.error("Failed to send admin cancellation email:", e));

    if (c.executionCtx?.waitUntil) {
      c.executionCtx.waitUntil(adminCancelEmailPromise);
    } else {
      void adminCancelEmailPromise;
    }

    await recordOrderEvent(db, {
      type: "order_cancelled",
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: "cancelled_by_admin",
      summary: {
        reason,
        refundType,
        refundAmount: effectiveRefundAmount,
      },
    });

    const redis = getRedisClient(c.env);
    if (redis) {
      cacheDel(redis, CACHE_KEYS.ADMIN_LIVE_SUMMARY).catch(() => {});
    }

    return c.json({
      success: true,
      message: `Order cancelled by admin. Refund decision: ${refundType}`,
      order: updated,
      refund: refundResult,
    });
  } catch (error) {
    console.error("Admin cancel order error:", error);
    return c.json({ success: false, message: "Internal server error" }, 500);
  }
});

export { adminOrderRoutes };
