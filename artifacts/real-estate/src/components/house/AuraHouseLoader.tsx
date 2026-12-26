import { lazy, Suspense, type ComponentProps } from "react";
import { X } from "lucide-react";
const House = lazy(() =>
  import("./AuraHouse").catch(() => ({
    default: ({ close }: ComponentProps<typeof import("./AuraHouse").default>) => (
      <button type="button" className="ah-loading" onClick={close}>
        Modeli nuk u ngarkua. Kthehu te turi. <X size={18} />
      </button>
    ),
  })),
);
export default function HouseLoader(props: ComponentProps<typeof import("./AuraHouse").default>) {
  return (
    <Suspense
      fallback={
        <button type="button" className="ah-loading" onClick={props.close}>
          Po hapet modeli 3D… <X size={18} />
        </button>
      }
    >
      <House {...props} />
    </Suspense>
  );
}
