/** Razorpay's own checkout window. Card and bank details are typed into Razorpay, never into this app. */
const SCRIPT = 'https://checkout.razorpay.com/v1/checkout.js';

interface Options {
  key_id: string;
  description: string;
  /** One-off payment. */
  order_id?: string;
  amount?: number;
  currency?: string;
  /** Auto-pay mandate, instead of an order. */
  subscription_id?: string;
}

type Gateway = new (options: Record<string, unknown>) => { open: () => void };

function load(): Promise<Gateway> {
  const ready = () => (window as unknown as { Razorpay?: Gateway }).Razorpay;
  return new Promise((resolve, reject) => {
    const existing = ready();
    if (existing) return resolve(existing);
    const script = document.createElement('script');
    script.src = SCRIPT;
    script.onload = () => (ready() ? resolve(ready()!) : reject(new Error('errors.network_error')));
    script.onerror = () => {
      script.remove();
      reject(new Error('errors.network_error'));
    };
    document.head.appendChild(script);
  });
}

/** Resolves true once the buyer finishes paying, false if they close the window. The webhook confirms it. */
export async function openRazorpay({ key_id, ...options }: Options): Promise<boolean> {
  const Razorpay = await load();
  return new Promise((resolve) => {
    new Razorpay({ key: key_id, ...options, handler: () => resolve(true), modal: { ondismiss: () => resolve(false) } }).open();
  });
}
