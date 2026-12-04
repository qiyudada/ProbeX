//! The Windows PnP backend against synthetic records (port of
//! `tests/test_usb_windows_backend.py` and the Windows half of `test_usb_tree.py`),
//! pinned against the Python goldens. Pure, so it runs on every platform.

mod usb_support;

mod usb_windows_backend {
    use probex_device::usb::backends::windows_pnp::{self as wp, PnpItem};
    use probex_device::usb::compositions::CompositionTable;
    use probex_device::usb::model::{self as m, UsbTree};
    use probex_device::usb::tree::{port_usb_info, usb_device_summaries};
    use serde_json::{json, Value};

    use super::usb_support::{assert_json_eq, find_json, fixture};

    fn items(value: &Value) -> Vec<PnpItem> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item.as_object().unwrap().clone())
            .collect()
    }

    fn win_tree(items: &[PnpItem]) -> UsbTree {
        let mut tree = wp::collect_tree_from(Ok(items.to_vec()));
        // Same composition table as the goldens: none.
        tree.hosts = wp::build_hosts_with(items, &CompositionTable::new());
        tree
    }

    fn ec200a() -> Vec<PnpItem> {
        items(&fixture("windows_pnp.golden.json")["items"]["ec200a"])
    }

    #[test]
    fn every_scenario_matches_python() {
        let golden = fixture("windows_pnp.golden.json");
        for (name, scenario) in golden["items"].as_object().unwrap() {
            let tree = win_tree(&items(scenario));
            let expected = &golden["trees"][name];
            let mut payload = tree.to_map(false);
            payload.insert("devices".into(), Value::Array(usb_device_summaries(&tree)));
            let outputs = json!({
                "full": tree.to_json(true),
                "payload": Value::Object(payload),
                "text": tree.format_text(false),
                "text_all_ports": tree.format_text(true),
            });
            let mut trimmed = expected.as_object().unwrap().clone();
            trimmed.remove("port_usb_info");
            trimmed.remove("find_node");
            assert_json_eq(&outputs, &Value::Object(trimmed), name);
            for (query, wanted) in expected["port_usb_info"].as_object().unwrap() {
                let actual = port_usb_info(query, &tree, std::path::Path::new("/sys"));
                assert_json_eq(
                    &actual.map(Value::Object).unwrap_or(Value::Null),
                    wanted,
                    &format!("{name} {query}"),
                );
            }
            for (query, wanted) in expected["find_node"].as_object().unwrap() {
                let actual = wp::find_node(&tree.hosts, query)
                    .map(|node| json!(node.id))
                    .unwrap_or(Value::Null);
                assert_eq!(&actual, wanted, "{name} find_node({query})");
            }
            for node in tree.walk() {
                assert_json_eq(
                    &node.to_json(true),
                    find_json(&expected["full"], &node.id).unwrap(),
                    &node.id,
                );
            }
        }
    }

    #[test]
    fn parsing_matches_python() {
        let golden = fixture("windows_pnp.golden.json");
        for (text, expected) in golden["parse"].as_object().unwrap() {
            let parsed: Vec<Value> = wp::parse_pnp_items(text)
                .into_iter()
                .map(Value::Object)
                .collect();
            assert_json_eq(&json!(parsed), expected, text);
        }
    }

    fn item(value: Value) -> PnpItem {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn identifier_fields() {
        let ec = ec200a();
        assert_eq!(wp::class_triple(&ec[3]), "FF/00/00");
        assert_eq!(
            wp::class_triple(&item(
                json!({"compatible_ids": "USB\\Class_00&SubClass_00&Prot_00"})
            )),
            ""
        );
        assert_eq!(
            wp::class_triple(&item(json!({"compatible_ids": "USB\\Class_FF"}))),
            "FF/??/??"
        );
        assert_eq!(wp::interface_number(&ec[3]), Some(2));
        assert_eq!(wp::interface_number(&ec[1]), None);
        assert_eq!(wp::com_port(&ec[3]), "COM5");
        assert_eq!(
            wp::com_port(&item(
                json!({"friendly": "Prolific USB-to-Serial Comm Port (com3)"})
            )),
            "COM3"
        );
        assert_eq!(wp::com_port(&ec[1]), "");
        assert_eq!(wp::display_name(&ec[3]), "Quectel USB AT Port");
        assert!(wp::is_hub(&ec[0]));
        assert!(wp::is_hub(&item(
            json!({"compatible_ids": "USB\\Class_09&SubClass_00&Prot_01"})
        )));
        assert!(!wp::is_hub(&ec[1]) && !wp::is_hub(&ec[3]));
    }

    #[test]
    fn parentage() {
        let ec = ec200a();
        assert_eq!(
            wp::parent_id(&ec[3]),
            "USB\\VID_2C7C&PID_6005\\0123456789ABCDEF"
        );
        let detached =
            item(json!({"instance_id": "USB\\VID_2C7C&PID_6005&MI_02\\6&1b2c3d4&0&0002"}));
        assert_eq!(
            wp::parent_id(&detached),
            "USB\\VID_2C7C&PID_6005\\6&1b2c3d4&0&0002"
        );
        let with_rev =
            item(json!({"instance_id": "USB\\VID_2C7C&PID_6005&REV_0318&MI_04\\SERIAL"}));
        assert_eq!(wp::parent_id(&with_rev), "USB\\VID_2C7C&PID_6005\\SERIAL");
        assert_eq!(
            wp::parent_id(&item(
                json!({"instance_id": "USB\\ROOT_HUB30\\4&2f0b0a3&0&0"})
            )),
            ""
        );
    }

    #[test]
    fn topology_and_roles() {
        let hosts = wp::build_hosts_with(&ec200a(), &CompositionTable::new());
        assert_eq!(hosts.len(), 1);
        let hub = &hosts[0];
        assert_eq!(hub.label, "根集线器 USB Root Hub (USB 3.0)");
        assert_eq!(hub.tty, ["COM5", "COM6"]);
        assert!(!hub.is_serial());
        let composite = &hub.children[0];
        let numbers: Vec<Option<i64>> = composite
            .children
            .iter()
            .map(|c| c.interface_number)
            .collect();
        assert_eq!(numbers, [Some(0), Some(2), Some(3)]);
        let ports: Vec<Option<i64>> = composite.children.iter().map(|c| c.port_number).collect();
        assert_eq!(ports, [Some(4); 3]);
        let at = &composite.children[1];
        assert_eq!(at.label, "接口 2（Quectel USB AT Port）");
        assert_eq!(
            (at.roles[0].kind.as_str(), at.roles[0].confidence.as_str()),
            ("at", "medium")
        );
        assert!(at.roles[0]
            .basis
            .iter()
            .any(|line| line.contains("Windows 设备友好名")));
        assert!(at.roles[0]
            .basis
            .iter()
            .any(|line| line.contains("由驱动或操作系统命名")));
        assert!(hosts
            .iter()
            .flat_map(|host| host.walk())
            .all(|node| node.descriptors.is_empty()));
        assert_eq!(wp::find_node(&hosts, "COM5").unwrap().kind, m::INTERFACE);
    }

    #[test]
    fn enumeration_failures_degrade_with_a_reason() {
        let failed = wp::collect_tree_from(Err("拒绝访问".into()));
        assert_eq!(failed.detail_level, m::DETAIL_TOPOLOGY);
        assert!(failed.hosts.is_empty() && !failed.warnings.is_empty());
        assert!(failed.detail_note.contains("拒绝访问"));
        let empty = wp::collect_tree_from(Ok(Vec::new()));
        assert!(empty.detail_note.contains("没有任何在线 USB 设备"));
        assert!(wp::DETAIL_NOTE.contains("描述符") && wp::DETAIL_NOTE.contains("不可用"));
    }
}
