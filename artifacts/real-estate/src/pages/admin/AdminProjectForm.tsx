import { useEffect, useState, useCallback, useRef } from "react";
import { useLocation, useParams } from "wouter";
import { useForm, useFieldArray } from "react-hook-form";
import { COUNTRY_CITY_OPTIONS, type CountryName } from "@/constants/locations";
import {
  ArrowLeft,
  Save,
  Plus,
  Trash2,
  Image as ImageIcon,
  Link as LinkIcon,
  Code,
  Building2,
  Phone,
  Mail,
} from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/lib/supabase";

const Input = ({ label, ...props }: any) => (
  <div className="space-y-2">
    <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
      {label}
    </label>
    <input
      className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary transition-colors"
      {...props}
    />
  </div>
);



// Keep the admin reference separate from the editable property and its save payload.
function PropertyEditorHeading({ propertyId, title }: { propertyId: string; title: string }) {
  const [reference, setReference] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;

    async function loadReference() {
      try {
        const { data } = await supabase
          .from("admin_property_references")
          .select("reference_code")
          .eq("property_id", propertyId)
          .abortSignal(signal)
          .maybeSingle();

        if (!signal.aborted) setReference(data?.reference_code?.trim() || "");
      } catch {
        if (!signal.aborted) setReference("");
      }
    }

    void loadReference();
    return () => controller.abort();
  }, [propertyId]);

  return (
    <div className="contents sm:block sm:min-w-0 sm:flex-1">
      <h1
        className="font-display text-xl font-bold leading-tight tracking-tight text-foreground [overflow-wrap:anywhere] max-sm:order-last max-sm:mt-2 max-sm:w-full sm:text-2xl"
        dir="auto"
      >
        {title.trim() || "Pronë"}
      </h1>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 max-sm:mx-2 max-sm:flex-1 sm:mt-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground max-[480px]:sr-only sm:text-[11px]">
          Edito projektin
        </span>
        <span
          className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5 text-xs leading-4 text-foreground"
          aria-busy={reference === null}
          title={reference === "" ? "ID e brendshme" : "ID e projektit"}
        >
          <span className="text-[10px] font-semibold tracking-wide text-muted-foreground">ID</span>
          <span className="min-w-0 select-all font-mono font-semibold tracking-wide [overflow-wrap:anywhere]">
            {reference === null ? "…" : reference || propertyId}
          </span>
        </span>
      </div>
    </div>
  );
}

export default function AdminProjectForm() {
  const { isAdmin, permissions, isLoading: authLoading } = useAuth();
  const [, setLocation] = useLocation();
  const { id } = useParams();
  const isEditing = !!id;
  const { toast } = useToast();


  const [projectToEdit, setProjectToEdit] = useState<any | null>(null);
  const [isLoading, setIsLoading] = useState(isEditing);
  const [isSaving, setIsSaving] = useState(false);



  useEffect(() => {
    if (authLoading) return;

    if (!isAdmin) {
      setLocation("/admin/login");
      return;
    }

    const fallbackAdminLocation = permissions.canViewClientVirtualTours
      ? "/admin/client-tours"
      : "/";

    if (!permissions.canViewProperties) {
      setLocation(fallbackAdminLocation);
      return;
    }

    if (!isEditing && !permissions.canCreateProperty) {
      setLocation("/admin");
      return;
    }

    if (isEditing && !permissions.canEditProperty) {
      setLocation("/admin");
      return;
    }
  }, [authLoading, isAdmin, isEditing, permissions, setLocation]);

  const {
    register,
    control,
    handleSubmit,
    reset,
    watch,
    setValue,
  } = useForm<any>({
    defaultValues: {
      status: "for_sale",
      images: [{ url: "", thumbnailUrl: "", caption: "", isPrimary: true }],
      customFields: {},
      title: "",
      description: "",
      country: "",
      city: "",
      address: "",
      price: "",
      currency: "EUR",
      areaM2: "",
      propertyType: "",
      bedrooms: "",
      bathrooms: "",
      livingRooms: "",
      floors: "",
      yearBuilt: "",
      virtualTourUrl: "",
      virtualTourEmbedCode: "",
      contactCompany: "",
      contactPhone: "",
      contactEmail: "",
      activeDays: 30,
    },
  });
  


const selectedCountry = watch("country") as CountryName | "";
const selectedCity = watch("city") as string;

const cityOptions: string[] = selectedCountry
  ? Array.from(COUNTRY_CITY_OPTIONS[selectedCountry])
  : [];

useEffect(() => {
  if (!selectedCountry) {
    setValue("city", "");
    return;
  }

  if (selectedCity && !cityOptions.includes(selectedCity)) {
    setValue("city", "");
  }
}, [selectedCountry, selectedCity, setValue]);

  const {
    fields: imageFields,
    append: appendImage,
    remove: removeImage,
  } = useFieldArray({
    control,
    name: "images",
  });
  
  const tabScrollYRef = useRef(0);
  const shouldRestoreAfterTabReturnRef = useRef(false);
  const isProgrammaticScrollRef = useRef(false);

  const scrollToSavedTabPosition = useCallback(() => {
    const targetY = tabScrollYRef.current;

    if (!Number.isFinite(targetY) || targetY <= 0) return;

    [0, 50, 150, 300].forEach((delay) => {
      window.setTimeout(() => {
        isProgrammaticScrollRef.current = true;

        window.scrollTo({
          top: targetY,
          left: 0,
          behavior: "auto",
        });

        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
      }, delay);
    });
  }, []);

  useEffect(() => {
    const saveBeforeLeavingTab = () => {
      if (isProgrammaticScrollRef.current) return;

      tabScrollYRef.current = window.scrollY;
      shouldRestoreAfterTabReturnRef.current = true;
    };

    const restoreAfterReturningToTab = () => {
      if (!shouldRestoreAfterTabReturnRef.current) return;

      shouldRestoreAfterTabReturnRef.current = false;
      scrollToSavedTabPosition();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        saveBeforeLeavingTab();
        return;
      }

      if (document.visibilityState === "visible") {
        restoreAfterReturningToTab();
      }
    };

    window.addEventListener("blur", saveBeforeLeavingTab);
    window.addEventListener("focus", restoreAfterReturningToTab);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("blur", saveBeforeLeavingTab);
      window.removeEventListener("focus", restoreAfterReturningToTab);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [scrollToSavedTabPosition]);

  const preserveScroll = useCallback((callback: () => void) => {
    const currentY = window.scrollY;

    callback();

    [0, 50, 150].forEach((delay) => {
      window.setTimeout(() => {
        isProgrammaticScrollRef.current = true;

        window.scrollTo({
          top: currentY,
          left: 0,
          behavior: "auto",
        });

        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
      }, delay);
    });
  }, []);

  const handleAddImage = useCallback(() => {
    preserveScroll(() => {
      appendImage(
        {
          url: "",
          thumbnailUrl: "",
          caption: "",
          isPrimary: false,
        },
        { shouldFocus: false },
      );
    });
  }, [appendImage, preserveScroll]);

  const handleRemoveImage = useCallback(
    (index: number) => {
      const confirmed = window.confirm(
        "A jeni i sigurt që dëshironi ta fshini këtë foto?",
      );

      if (!confirmed) return;

      preserveScroll(() => {
        removeImage(index);
      });
    },
    [removeImage, preserveScroll],
  );

  useEffect(() => {
    const fetchProject = async () => {
      if (
        authLoading ||
        !isAdmin ||
        !permissions.canViewProperties ||
        !permissions.canEditProperty ||
        !isEditing ||
        !id
      ) return;

      setIsLoading(true);

      const { data, error } = await supabase
        .from("properties")
        .select("*")
        .eq("id", id)
        .single();

      if (error || !data) {
        console.error("Fetch property error:", error);
        toast({
          title: "Gabim",
          description: "Prona nuk u gjet.",
          variant: "destructive",
        });
        setLocation("/admin");
        return;
      }

      setProjectToEdit(data);
      setIsLoading(false);
    };

    fetchProject();
  }, [
    authLoading,
    isAdmin,
    id,
    isEditing,
    permissions.canEditProperty,
    permissions.canViewProperties,
    setLocation,
    toast,
  ]);

  useEffect(() => {
    if (isEditing && projectToEdit) {
      reset({
        title: projectToEdit.title || "",
        description: projectToEdit.description || "",
        country: projectToEdit.country || "",
        city: projectToEdit.city || "",
        address: projectToEdit.address || "",
        status: projectToEdit.status || "for_sale",
        price: projectToEdit.price ?? "",
        currency: projectToEdit.currency || "",
        areaM2: projectToEdit.area_m2 ?? projectToEdit.areaM2 ?? "",
        propertyType:
          projectToEdit.property_type ?? projectToEdit.propertyType ?? "",
        bedrooms: projectToEdit.bedrooms ?? "",
        bathrooms: projectToEdit.bathrooms ?? "",
        livingRooms:
          projectToEdit.living_rooms ?? projectToEdit.livingRooms ?? "",
        floors: projectToEdit.floors ?? "",
        yearBuilt: projectToEdit.year_built ?? projectToEdit.yearBuilt ?? "",
        virtualTourUrl:
          projectToEdit.virtual_tour_url ?? projectToEdit.virtualTourUrl ?? "",
        virtualTourEmbedCode:
          projectToEdit.virtual_tour_embed_code ??
          projectToEdit.virtualTourEmbedCode ??
          "",
        contactCompany:
          projectToEdit.contact_company ?? projectToEdit.contactCompany ?? "",
        contactPhone:
          projectToEdit.contact_phone ?? projectToEdit.contactPhone ?? "",
        contactEmail:
          projectToEdit.contact_email ?? projectToEdit.contactEmail ?? "",
        images:
          Array.isArray(projectToEdit.images) && projectToEdit.images.length > 0
            ? projectToEdit.images
            : [{ url: "", caption: "", isPrimary: true }],
        activeDays: projectToEdit.active_days ?? 30,
      });
    }
  }, [projectToEdit, isEditing, reset]);

  const onSubmit = async (data: any) => {
    try {
      if (!isEditing && !permissions.canCreateProperty) {
        toast({
          title: "Pa akses",
          description: "Nuk ke leje për të krijuar prona.",
          variant: "destructive",
        });
        return;
      }

      if (isEditing && !permissions.canEditProperty) {
        toast({
          title: "Pa akses",
          description: "Nuk ke leje për të edituar prona.",
          variant: "destructive",
        });
        return;
      }

      setIsSaving(true);

      const cleanedImages = (data.images || []).filter(
        (img: any) => img?.url && img.url.trim() !== "",
      );

      const numericFields = [
        "price",
        "areaM2",
        "bedrooms",
        "bathrooms",
        "livingRooms",
        "floors",
        "yearBuilt",
        "activeDays",
      ];

      numericFields.forEach((field) => {
        if (
          data[field] !== null &&
          data[field] !== undefined &&
          data[field] !== ""
        ) {
          data[field] = Number(data[field]);
        } else {
          data[field] = null;
        }
      });

      const nowIso = new Date().toISOString();
      const expiresAt =
        data.activeDays && data.activeDays > 0
          ? new Date(Date.now() + data.activeDays * 24 * 60 * 60 * 1000).toISOString()
          : null;

      const payload = {
        title: data.title || "",
        description: data.description || "",
        country: data.country || "",
        city: data.city || "",
        address: data.address || "",
        status: data.status || "for_sale",
        price: data.price,
        currency: "EUR",
        area_m2: data.areaM2,
        property_type: data.propertyType || "",
        bedrooms: data.bedrooms,
        bathrooms: data.bathrooms,
        living_rooms: data.livingRooms,
        floors: data.floors,
        year_built: data.yearBuilt,
        virtual_tour_url: data.virtualTourUrl || "",
        virtual_tour_embed_code: data.virtualTourEmbedCode || "",
        contact_company: data.contactCompany || "",
        contact_phone: data.contactPhone || "",
        contact_email: data.contactEmail || "",
        images: cleanedImages,
        location: [data.city, data.country].filter(Boolean).join(", "),
        active_days: data.activeDays,
      };

      if (isEditing) {
        const updatePayload: any = { ...payload };

        if (projectToEdit?.listing_status === "expired" || projectToEdit?.listing_status === "paused") {
          updatePayload.listing_status = "active";
          updatePayload.is_paused = false;
          updatePayload.published_at = nowIso;
          updatePayload.expires_at = expiresAt;
        } else if (data.activeDays) {
          updatePayload.expires_at = expiresAt;
        }

        const { error } = await supabase
          .from("properties")
          .update(updatePayload)
          .eq("id", id);

        if (error) throw error;

        toast({
          title: "Sukses",
          description: "Prona u përditësua me sukses.",
        });
      } else {
        const insertPayload = {
          ...payload,
          listing_status: "active",
          is_paused: false,
          published_at: nowIso,
          expires_at: expiresAt,
        };

        const { error } = await supabase.from("properties").insert([insertPayload]);

        if (error) throw error;

        toast({
          title: "Sukses",
          description: "Prona u krijua me sukses.",
        });
      }

      setLocation("/admin");
    } catch (error: any) {
      console.error("Save property error:", error);
      toast({
        title: "Gabim në ruajtjen e pronës",
        description: error.message || "Ndodhi një gabim i papritur.",
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  };

  if (authLoading || (isEditing && isLoading)) {
    return <div className="p-8 text-foreground">Loading...</div>;
  }

  if (!isAdmin || !permissions.canViewProperties) return null;

  return (
    <div className="min-h-screen bg-background text-foreground pb-24">
      <div className={`sticky top-0 z-40 bg-background/80 backdrop-blur-xl border-b border-border p-4 md:p-6 flex items-center justify-between${isEditing ? " max-sm:flex-wrap" : ""}`}>
        <div className={isEditing ? "contents sm:flex sm:min-w-0 sm:flex-1 sm:items-center sm:gap-4 sm:pr-3" : "flex items-center gap-4"}>
          <button
            onClick={() => setLocation("/admin")}
            className="w-10 h-10 rounded-full bg-muted hover:bg-muted/80 flex items-center justify-center text-foreground transition-colors"
          >
            <ArrowLeft size={20} />
          </button>
          {id ? (
            projectToEdit && String(projectToEdit.id) === id ? (
              <PropertyEditorHeading
                key={id}
                propertyId={id}
                title={projectToEdit.title ?? ""}
              />
            ) : (
              <h1 className="font-display text-xl font-bold">Duke ngarkuar…</h1>
            )
          ) : (
            <div>
              <h1 className="font-display text-2xl font-bold text-foreground leading-none">
                Projekt i Ri
              </h1>
              <p className="text-muted-foreground text-xs uppercase tracking-widest mt-1">
                Konfigurimi i Listimit
              </p>
            </div>
          )}
        </div>

        <button
          onClick={handleSubmit(onSubmit)}
          disabled={isSaving}
          className="flex items-center gap-2 px-6 py-3 bg-primary text-primary-foreground font-bold tracking-widest uppercase text-sm rounded-xl hover:bg-white hover:text-foreground transition-colors disabled:opacity-50"
        >
          <Save size={18} />{" "}
          {isSaving ? "Duke ruajtur..." : isEditing ? "Ruaj" : "Publiko"}
        </button>
      </div>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 mt-8">
        <form className="space-y-8">
          <div className="glass-panel p-6 md:p-8 rounded-2xl space-y-6">
            <h2 className="font-display text-xl text-primary border-b border-border pb-4">
              Detajet Thelbësore
            </h2>

            <Input
              label="Titulli i Pronës *"
              {...register("title", { required: true })}
              placeholder="P.sh., Vila e Luksit"
            />

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-2">
  <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
    Shteti *
  </label>
  <select
    {...register("country", { required: true })}
    className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary transition-colors appearance-none cursor-pointer"
  >
    <option value="">Zgjidh shtetin</option>
    {Object.keys(COUNTRY_CITY_OPTIONS).map((country) => (
      <option key={country} value={country}>
        {country}
      </option>
    ))}
  </select>
</div>

<div className="space-y-2">
  <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
    Qyteti *
  </label>
  <select
    {...register("city", { required: true })}
    disabled={!selectedCountry}
    className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary transition-colors appearance-none cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
  >
    <option value="">
      {selectedCountry ? "Zgjidh qytetin" : "Së pari zgjidh shtetin"}
    </option>

    {cityOptions.map((city) => (
      <option key={city} value={city}>
        {city}
      </option>
    ))}
  </select>
</div>
              <Input
  label="Fshati / Lagjja / Adresa e saktë"
  {...register("address")}
  placeholder="P.sh., Vitomiricë, Rr. Kryesore, afër shkollës"
/>

              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                  Statusi *
                </label>
                <select
                  {...register("status")}
                  className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary appearance-none cursor-pointer"
                >
                  <option value="for_sale">Në Shitje</option>
                  {/* <option value="sold">Shitur</option> */}
                  {/* <option value="rented">Dhënë me Qira</option> */}
                  <option value="for_rent">Me Qira</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <Input
                label="Aktiv për sa ditë"
                type="number"
                min="1"
                {...register("activeDays")}
              />
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                  Shënim
                </label>
                <div className="w-full bg-muted border border-border rounded-xl px-4 py-3 text-muted-foreground">
                  Pas skadimit, projekti largohet nga faqja publike dhe mbetet vetëm në admin si “Skaduar”.
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                Përshkrimi
              </label>
              <textarea
                {...register("description")}
                rows={5}
                className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary resize-none"
              />
            </div>
          </div>

          <div className="glass-panel p-6 md:p-8 rounded-2xl space-y-6">
            <h2 className="font-display text-xl text-primary border-b border-border pb-4">
              Specifikimet
            </h2>
<div className="grid grid-cols-2 md:grid-cols-4 gap-6">
  <Input label="Çmimi" type="number" {...register("price")} />
  <Input label="Sipërfaqja (m²)" type="number" {...register("areaM2")} />


<div className="flex flex-col gap-1.5">
  <label className="text-sm font-medium text-foreground">Lloji i Pronës</label>
  <select
    {...register("propertyType")}
    className="bg-background border border-border rounded-xl px-4 py-2.5 text-sm text-foreground focus:outline-none focus:border-primary appearance-none cursor-pointer transition-colors"
  >
    <option value="">-- Zgjidh llojin --</option>
    <option value="apartment">Apartament</option>
    <option value="house">Shtëpi</option>
    <option value="villa">Vilë</option>
    <option value="land">Tokë</option>
    <option value="commercial">Komerciale</option>
    <option value="office">Zyrë</option>
    <option value="garage">Garazh</option>
    <option value="warehouse">Depo</option>
  </select>
</div>

           <Input
                label="Dhoma Gjumi"
                type="number"
                {...register("bedrooms")}
              />
              <Input
                label="Banjo"
                type="number"
                {...register("bathrooms")}
              />
              <Input
                label="Dhoma Ndenjeje"
                type="number"
                {...register("livingRooms")}
              />
              <Input label="Kate" type="number" {...register("floors")} />
              <Input
                label="Viti i Ndërtimit"
                type="number"
                {...register("yearBuilt")}
              />
            </div>
          </div>

          <div className="glass-panel p-6 md:p-8 rounded-2xl space-y-6 border-l-4 border-l-primary">
            <h2 className="font-display text-xl text-primary border-b border-border pb-4 flex items-center gap-2">
              Eksperienca Virtuale (Tur 360°)
            </h2>
            <p className="text-sm text-muted-foreground">
              Ofroni një link direkt për turin OSE kod embed (iframe) nga
              ofrues si Kuula, Matterport etj.
            </p>

            <div className="space-y-6">
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-2">
                  <LinkIcon size={14} />
                  URL e Turit
                </label>
                <input
                  type="url"
                  className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary"
                  {...register("virtualTourUrl")}
                  placeholder="https://kuula.co/share/..."
                />
              </div>

              <div className="flex items-center gap-4 text-muted-foreground uppercase text-xs font-bold before:flex-1 before:h-px before:bg-border after:flex-1 after:h-px after:bg-border">
                OSE
              </div>

              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-2">
                  <Code size={14} />
                  Kodi Embed (HTML)
                </label>
                <textarea
                  rows={4}
                  className="w-full font-mono text-sm bg-background border border-border rounded-xl px-4 py-3 text-primary/80 focus:outline-none focus:border-primary resize-none"
                  {...register("virtualTourEmbedCode")}
                  placeholder="<iframe src='...' allowfullscreen></iframe>"
                />
              </div>
            </div>
          </div>

          <div className="glass-panel p-6 md:p-8 rounded-2xl space-y-6 border-l-4 border-l-primary/60">
            <h2 className="font-display text-xl text-primary border-b border-border pb-4 flex items-center gap-2">
              <Building2 size={20} /> Kontakti i Kompanisë (Kërko Informacion)
            </h2>
            <p className="text-sm text-muted-foreground">
              Këto të dhëna do shfaqen tek seksioni "Kërko Informacion" në
              faqen e pronës.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-2">
                  <Building2 size={14} /> Emri i Kompanisë
                </label>
                <input
                  className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary transition-colors"
                  {...register("contactCompany")}
                  placeholder="P.sh., Aura Estates SH.P.K."
                />
              </div>

              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-2">
                  <Phone size={14} /> Numri i Telefonit
                </label>
                <input
                  className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary transition-colors"
                  {...register("contactPhone")}
                  placeholder="+355 69 123 4567"
                />
              </div>

              <div className="space-y-2">
                <label className="text-xs font-medium text-muted-foreground uppercase tracking-wider flex items-center gap-2">
                  <Mail size={14} /> Adresa Email
                </label>
                <input
                  type="email"
                  className="w-full bg-background border border-border rounded-xl px-4 py-3 text-foreground focus:outline-none focus:border-primary transition-colors"
                  {...register("contactEmail")}
                  placeholder="info@kompania.al"
                />
              </div>
            </div>
          </div>

          <div className="glass-panel p-6 md:p-8 rounded-2xl space-y-6">
            <div className="flex items-center justify-between border-b border-border pb-4">
              <h2 className="font-display text-xl text-primary flex items-center gap-2">
                <ImageIcon size={20} /> Galeria e Fotove
              </h2>
            </div>

            <div className="space-y-4">
              {imageFields.map((field, index) => (
                <div
                  key={field.id}
                  className="flex gap-4 items-start bg-muted/40 p-4 rounded-xl border border-border"
                >
                  <div className="flex-1 space-y-4">
                    <input
                      {...register(`images.${index}.url` as const)}
                      placeholder="URL e Fotos (https://...)"
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground"
                    />
					<input
  {...register(`images.${index}.thumbnailUrl` as const)}
  placeholder="Thumbnail URL (https://...)"
  className="w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground"
/>
                    <input
                      {...register(`images.${index}.caption` as const)}
                      placeholder="Përshkrimi (Opsionale)"
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground"
                    />
                  </div>

                  <div className="flex flex-col items-center gap-4 pt-2">
                    <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                      <input
                        type="radio"
                        name="primaryImage"
                        checked={!!watch(`images.${index}.isPrimary`)}
                        onChange={() => {
                          imageFields.forEach((_, i) => {
                            setValue(`images.${i}.isPrimary`, false);
                          });
                          setValue(`images.${index}.isPrimary`, true);
                        }}
                        className="accent-primary"
                      />
                      Kryesore
                    </label>

<button
  type="button"
  onClick={() => handleRemoveImage(index)}
                      className="text-destructive hover:text-red-400 p-2 bg-destructive/10 rounded-lg"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              ))}
			  
			  <div className="pt-4 flex justify-end">
  <button
    type="button"
    onClick={handleAddImage}
    className="flex items-center gap-2 px-4 py-2 text-primary font-bold text-sm hover:text-foreground transition-colors"
  >
    <Plus size={16} />
    Shto Foto
  </button>
</div>

              {imageFields.length === 0 && (
                <p className="text-center text-muted-foreground py-4">
                  Nuk u shtuan foto. Kliko "Shto Foto" më sipër.
                </p>
              )}
            </div>
          </div>
        </form>
      </main>
    </div>
  );
}