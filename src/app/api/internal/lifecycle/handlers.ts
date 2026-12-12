import type { LifecycleModuleHandlers } from "@/modules/lifecycle-email/server";
import { deliverFeedbackEmail } from "@/modules/feedback/server/feedbackDelivery";
import { deliverViewAlert } from "@/modules/view-alerts/server/viewAlertDelivery";

/**
 * Lifecycle emails that other modules deliver. The hosted worker (the process
 * route) and the local processor both run the queue with these, so a module
 * never imports another one.
 */
export const lifecycleModuleHandlers: LifecycleModuleHandlers = {
  viewAlert: (visitId) => deliverViewAlert(visitId),
  feedbackReceived: (feedbackId) => deliverFeedbackEmail(feedbackId),
};
